import { randomUUID } from "node:crypto";
import { createDiagnosticStore } from "./wealth-agent-diagnostics.js";
import { createMarketFileChannel } from "./market-file-channel.js";
import { buildReportSpec, resolveReportMode } from "./report-spec.js";
import { createUsageLedger } from "./usage-ledger.js";
import {
  buildOutlineInstruction,
  buildBatchInstruction,
  parseOutline,
  planBatches,
  assembleReport,
  inspectReport,
  toChineseNumber
} from "./report-compose.js";

const DEFAULT_AGENT_ID = "agent_01M1AB3GRFAR44G0ED9RQ51WY9";
const DEFAULT_AGENT_NAME = "身家诊断专家";
const DEFAULT_API_BASE = "https://www.codebuddy.cn/v2/agentos";
const DEFAULT_TOKEN_URL = "https://copilot.tencent.com/oauth2/token";
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_CONTEXT_BYTES = 180 * 1024;
const MAX_PROMPT_BYTES = 20 * 1024;

class WorkBuddyError extends Error {
  constructor(message, statusCode = 502, code = "WORKBUDDY_ERROR", details = undefined) {
    super(message);
    this.name = "WorkBuddyError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function parseBoolean(value, fallback = false) {
  if (value == null || value === "") return fallback;
  return ["1", "true", "yes", "on"].includes(String(value).toLowerCase());
}

function safeNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function byteLength(value) {
  return Buffer.byteLength(typeof value === "string" ? value : JSON.stringify(value), "utf8");
}

function sanitizeProviderMessage(payload, fallback) {
  const candidate = payload?.msg || payload?.message || payload?.error?.message;
  if (typeof candidate !== "string" || !candidate.trim()) return fallback;
  return candidate.replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]").slice(0, 300);
}

function isRuntimeAuthenticationPrompt(text) {
  return typeof text === "string" &&
    /authentication required/i.test(text) &&
    /\/login/i.test(text);
}

function runtimeAuthenticationDetails(text) {
  if (!isRuntimeAuthenticationPrompt(text)) return {};
  const capture = pattern => text.match(pattern)?.[1] || null;
  return {
    authType: capture(/auth-type:([^,\s)]+)/i),
    tokenType: capture(/token-type:([^,\s)]+)/i),
    credentialLength: safeNumber(capture(/token-length:(\d+)/i), null),
    target: capture(/target:\s*([^\s)]+)/i),
    providerReference: capture(/\)\s*\(([^)]+)\)\s*$/)
  };
}

function safeHost(value) {
  try { return new URL(value).host; } catch { return "invalid-url"; }
}

function diagnosticApiPath(path) {
  return String(path)
    .replace(/\/runtimes\/[^/]+/g, "/runtimes/:runtimeId")
    .replace(/\/sessions\/[^/]+/g, "/sessions/:sessionId");
}

function extractRuntimeId(rawText, parsed) {
  const parsedId = parsed?.data?.id;
  const match = rawText.match(/"data"\s*:\s*\{\s*"id"\s*:\s*(?:"(\d+)"|(\d+))/);
  if (match) return match[1] || match[2];
  if (typeof parsedId === "string" || typeof parsedId === "number") return String(parsedId);
  return "";
}

function timeoutPromise(milliseconds, message, onTimeout) {
  let timer;
  const promise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.();
      reject(new WorkBuddyError(message, 504, "WORKBUDDY_TIMEOUT"));
    }, milliseconds);
    timer.unref?.();
  });
  return { promise, clear: () => clearTimeout(timer) };
}

async function fetchHeadersWithTimeout(fetchImpl, url, options, timeoutMs, message) {
  const controller = new AbortController();
  const upstreamSignal = options.signal;
  const abortFromUpstream = () => controller.abort(upstreamSignal?.reason);
  if (upstreamSignal?.aborted) abortFromUpstream();
  else upstreamSignal?.addEventListener("abort", abortFromUpstream, { once: true });
  const timeout = timeoutPromise(timeoutMs, message, () => controller.abort());
  try {
    return await Promise.race([
      fetchImpl(url, { ...options, signal: controller.signal }),
      timeout.promise
    ]);
  } finally {
    timeout.clear();
  }
}

async function readJsonResponse(response) {
  const rawText = await response.text();
  let payload;
  try {
    payload = rawText ? JSON.parse(rawText) : {};
  } catch {
    throw new WorkBuddyError("WorkBuddy 返回了无法解析的响应。", 502, "INVALID_PROVIDER_RESPONSE");
  }
  return { payload, rawText };
}

function extractTextParts(value, depth = 0, seen = new Set()) {
  if (depth > 6 || value == null) return [];
  if (typeof value === "string") return value ? [value] : [];
  if (typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);

  if (Array.isArray(value)) {
    return value.flatMap(item => extractTextParts(item, depth + 1, seen));
  }

  if (typeof value.text === "string" && value.text) return [value.text];
  const parts = [];
  for (const key of ["content", "message", "output", "parts", "delta"]) {
    if (value[key] != null) parts.push(...extractTextParts(value[key], depth + 1, seen));
  }
  return parts;
}

function processSseBlock(block, onEnvelope) {
  const data = block
    .split(/\r?\n|\r/)
    .filter(line => line.startsWith("data:"))
    .map(line => line.slice(5).trimStart())
    .join("\n")
    .trim();
  if (!data || data === "[DONE]") return;
  try {
    const payload = JSON.parse(data);
    if (Array.isArray(payload)) payload.forEach(onEnvelope);
    else onEnvelope(payload);
  } catch {
    // Ignore keep-alive or non-JSON events. ACP payloads are JSON-RPC envelopes.
  }
}

async function consumeSse(body, onEnvelope) {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split(/\r\n\r\n|\n\n|\r\r/);
    buffer = blocks.pop() || "";
    blocks.forEach(block => processSseBlock(block, onEnvelope));
  }

  buffer += decoder.decode();
  if (buffer.trim()) processSseBlock(buffer, onEnvelope);
}

class AcpConnection {
  constructor({ url, token, fetchImpl, rpcTimeoutMs, noTextGraceMs, promptTimeoutMs = 180_000, modelId = "" }) {
    this.url = url;
    this.token = token;
    this.fetchImpl = fetchImpl;
    this.rpcTimeoutMs = rpcTimeoutMs;
    this.noTextGraceMs = noTextGraceMs;
    this.promptTimeoutMs = promptTimeoutMs;
    this.modelId = modelId;
    this.connectionId = "";
    this.rpcId = 0;
    this.pending = new Map();
    this.notificationAbort = null;
    this.notificationTask = null;
    this.notificationAlive = false;
    this.closed = false;
    this.activeTurn = null;
  }

  authHeaders(extra = {}) {
    return {
      Authorization: `Bearer ${this.token}`,
      ...extra
    };
  }

  emitText(value, source) {
    if (!this.activeTurn) return;
    const parts = extractTextParts(value);
    for (const text of parts) {
      if (!text) continue;
      if (isRuntimeAuthenticationPrompt(text)) {
        this.activeTurn.authRequired = true;
        this.activeTurn.authDetails = runtimeAuthenticationDetails(text);
        this.activeTurn.trace?.event("runtime.authentication_required", "error", {
          source,
          ...this.activeTurn.authDetails
        });
        continue;
      }
      this.activeTurn.textChunks += 1;
      this.activeTurn.sources.add(source);
      this.activeTurn.emit({ type: "text", text });
    }
  }

  handleEnvelope(envelope) {
    if (Array.isArray(envelope)) {
      envelope.forEach(item => this.handleEnvelope(item));
      return;
    }
    if (envelope?.data && !envelope.method && !Object.prototype.hasOwnProperty.call(envelope, "id")) {
      this.handleEnvelope(envelope.data);
      return;
    }

    if (envelope && Object.prototype.hasOwnProperty.call(envelope, "id") &&
      (Object.prototype.hasOwnProperty.call(envelope, "result") || Object.prototype.hasOwnProperty.call(envelope, "error"))) {
      const id = Number(envelope.id);
      const pending = this.pending.get(id);
      if (pending) {
        this.pending.delete(id);
        pending.clear();
        if (envelope.error) {
          pending.reject(new WorkBuddyError(
            sanitizeProviderMessage(envelope.error, "WorkBuddy ACP 请求失败。"),
            502,
            "ACP_RPC_ERROR"
          ));
        } else {
          if (pending.method === "session/prompt" && this.activeTurn?.textChunks === 0) {
            this.emitText(envelope.result, "prompt_result");
          }
          pending.resolve(envelope.result || {});
        }
      }
    }

    if (envelope?.method !== "session/update") return;
    const update = envelope.params?.update || envelope.params || {};
    const type = update.sessionUpdate || update.session_update || update.type || "unknown";
    this.activeTurn?.updateTypes.add(String(type));
    if (["agent_message_chunk", "agent_message", "assistant_message_chunk", "assistant_message"].includes(type)) {
      this.emitText(update.content ?? update.message ?? update, type);
    } else if (type === "agent_thought_chunk") {
      this.activeTurn?.emit({ type: "status", text: "专家正在推演诊断结论…" });
    } else if (type === "tool_call") {
      this.activeTurn?.emit({ type: "status", text: update.title || "专家正在调用诊断工具…" });
    } else if (type === "tool_call_update") {
      const label = update.status === "failed" ? "工具调用未完成" : "诊断工具已完成";
      this.activeTurn?.emit({ type: "status", text: label });
    } else if (type === "plan") {
      this.activeTurn?.emit({ type: "status", text: "专家正在形成诊断步骤…" });
    } else if (type === "usage_update") {
      // 云端每轮会报一次真实用量（inputTokens/outputTokens/cachedReadTokens/model），
      // 这是唯一拿得到的准确口径——没有计费接口，但 token 是积分折算的依据。
      // 一轮里可能来多条（内部多次请求），所以累加而不是覆盖。
      const turn = this.activeTurn;
      if (turn) {
        const prev = turn.usage || { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, requests: 0 };
        turn.usage = {
          model: update.model || prev.model || "",
          inputTokens: prev.inputTokens + (Number(update.inputTokens) || 0),
          outputTokens: prev.outputTokens + (Number(update.outputTokens) || 0),
          cachedReadTokens: prev.cachedReadTokens + (Number(update.cachedReadTokens) || 0),
          requests: prev.requests + 1
        };
      }
      turn?.trace?.event("acp.usage", "success", {
        model: update.model || "",
        inputTokens: Number(update.inputTokens) || 0,
        outputTokens: Number(update.outputTokens) || 0,
        cachedReadTokens: Number(update.cachedReadTokens) || 0,
        costAmount: update.cost?.amount ?? null,
        costCurrency: update.cost?.currency || ""
      });
    }
  }

  createPending(id, method, timeoutMs = this.rpcTimeoutMs) {
    let timer;
    const promise = new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new WorkBuddyError("等待 WorkBuddy ACP 响应超时。", 504, "ACP_TIMEOUT"));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { method, resolve, reject, clear: () => clearTimeout(timer) });
    });
    return promise;
  }

  async connect(trace) {
    const finish = trace?.span("acp.notification.connect", {
      endpointHost: safeHost(this.url),
      credentialLength: this.token.length
    });
    this.notificationAbort?.abort();
    const notificationAbort = new AbortController();
    this.notificationAbort = notificationAbort;
    this.closed = false;
    let response;
    try {
      response = await fetchHeadersWithTimeout(
        this.fetchImpl,
        this.url,
        {
          method: "GET",
          headers: this.authHeaders({ Accept: "text/event-stream", "Cache-Control": "no-cache" }),
          signal: notificationAbort.signal
        },
        20_000,
        "连接 WorkBuddy ACP 通知通道超时。"
      );
    } catch (error) {
      finish?.("error", { errorCode: error.code || "FETCH_ERROR", message: error.message });
      throw error;
    }
    if (!response.ok) {
      finish?.("error", { httpStatus: response.status });
      throw new WorkBuddyError(`WorkBuddy ACP 连接失败（HTTP ${response.status}）。`, 502, "ACP_CONNECT_FAILED");
    }
    this.connectionId = response.headers.get("Acp-Connection-Id") || response.headers.get("acp-connection-id") || "";
    if (!this.connectionId) {
      finish?.("error", { httpStatus: response.status, connectionIdPresent: false });
      throw new WorkBuddyError("WorkBuddy ACP 未返回连接标识。", 502, "ACP_CONNECTION_ID_MISSING");
    }
    finish?.("success", { httpStatus: response.status, connectionIdPresent: true });
    this.notificationAlive = true;
    this.notificationTask = consumeSse(response.body, envelope => this.handleEnvelope(envelope))
      .catch(error => {
        if (error?.name !== "AbortError") {
          for (const pending of this.pending.values()) {
            pending.clear();
            pending.reject(new WorkBuddyError("WorkBuddy ACP 长连接已中断。", 502, "ACP_DISCONNECTED"));
          }
          this.pending.clear();
        }
      })
      .finally(() => {
        if (this.notificationAbort === notificationAbort) this.notificationAlive = false;
      });
  }

  async rpc(method, params, timeoutMs = this.rpcTimeoutMs, trace) {
    const finishTransport = trace?.span("acp.rpc.transport", { method, timeoutMs });
    const id = ++this.rpcId;
    const pending = this.createPending(id, method, timeoutMs);
    let response;
    try {
      response = await fetchHeadersWithTimeout(
        this.fetchImpl,
        this.url,
        {
          method: "POST",
          headers: this.authHeaders({
            "Acp-Connection-Id": this.connectionId,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          }),
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
        },
        20_000,
        `发送 ${method} 请求超时。`
      );
    } catch (error) {
      finishTransport?.("error", { errorCode: error.code || "FETCH_ERROR", message: error.message });
      const waiting = this.pending.get(id);
      waiting?.clear();
      waiting?.reject(error);
      this.pending.delete(id);
      return pending;
    }

    if (![200, 202].includes(response.status)) {
      finishTransport?.("error", { httpStatus: response.status });
      const error = new WorkBuddyError(`WorkBuddy ACP ${method} 失败（HTTP ${response.status}）。`, 502, "ACP_HTTP_ERROR");
      const waiting = this.pending.get(id);
      waiting?.clear();
      waiting?.reject(error);
      this.pending.delete(id);
      return pending;
    }

    const contentType = response.headers.get("content-type") || "";
    finishTransport?.("success", {
      httpStatus: response.status,
      contentType: contentType.split(";")[0] || "unspecified"
    });
    if (response.status === 200 && contentType.includes("text/event-stream")) {
      void consumeSse(response.body, envelope => this.handleEnvelope(envelope)).catch(error => {
        const waiting = this.pending.get(id);
        if (waiting) {
          waiting.clear();
          this.pending.delete(id);
          waiting.reject(error);
        }
      });
    } else if (response.status === 200 && contentType.includes("application/json")) {
      const { payload } = await readJsonResponse(response);
      this.handleEnvelope(payload);
    }

    return pending;
  }

  async initializeAndLoad(sessionId, trace) {
    const finishInitialize = trace?.span("acp.initialize");
    try {
      await this.rpc("initialize", {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
        clientInfo: { name: "dreamworks-succession-ecosystem", version: "1.0.0" }
      }, this.rpcTimeoutMs, trace);
      finishInitialize?.("success");
    } catch (error) {
      finishInitialize?.("error", { errorCode: error.code, message: error.message });
      throw error;
    }

    const finishLoad = trace?.span("acp.session.load", { sessionIdPresent: Boolean(sessionId) });
    try {
      await this.rpc("session/load", { sessionId, cwd: "/workspace", mcpServers: [] }, 45_000, trace);
      finishLoad?.("success");
      return sessionId;
    } catch (error) {
      finishLoad?.("error", { errorCode: error.code, message: error.message });
      if (error.code !== "ACP_RPC_ERROR" && error.code !== "ACP_TIMEOUT") throw error;
      const finishNew = trace?.span("acp.session.new", { fallbackFromLoad: true });
      const result = await this.rpc("session/new", { cwd: "/workspace", mcpServers: [] }, 45_000, trace);
      finishNew?.("success", { sessionIdPresent: Boolean(result.sessionId || result.id) });
      return String(result.sessionId || result.id || sessionId);
    }
  }

  async setMode(sessionId, mode, trace) {
    if (!mode || mode === "default") return;
    try {
      await this.rpc("session/set_mode", { sessionId, modeId: mode }, 20_000, trace);
      trace?.event("acp.session.mode", "success", { mode });
    } catch (error) {
      trace?.event("acp.session.mode", "warning", { mode, errorCode: error.code });
      // Optional compatibility setting. The diagnostic chat still works in default mode.
    }
  }

  /**
   * 钉住模型。不指定时云端按任务自己挑（实测会给 glm-5.3-flash），
   * 研报改写要前后一致，所以市场专员这条路显式指定。
   * 失败只记 warning：宁可继续跑默认模型，也不要让访客卡住。
   */
  async setModel(sessionId, trace) {
    const modelId = String(this.modelId || "").trim();
    if (!modelId) return;
    try {
      await this.rpc("session/set_model", { sessionId, modelId }, 20_000, trace);
      trace?.event("acp.session.model", "success", { modelId });
    } catch (error) {
      trace?.event("acp.session.model", "warning", { modelId, errorCode: error.code });
    }
  }

  async prompt(sessionId, text, emit, trace, options = {}) {
    if (this.activeTurn) {
      throw new WorkBuddyError("上一轮专家诊断尚未结束，请稍候。", 409, "PROMPT_IN_PROGRESS");
    }
    // 追问可以带截图：ACP 的 prompt 是内容块数组，除 text 外还能塞 image 块。
    // 文字放前面、图片放后面——问题是"这张图里这段话什么意思"，图是补充材料。
    const contentParts = Array.isArray(options.parts) && options.parts.length
      ? [{ type: "text", text }, ...options.parts]
      : [{ type: "text", text }];
    let activeSessionId = sessionId;
    if (!this.notificationAlive && !this.closed) {
      trace?.event("acp.reconnect", "start", { reason: "notification_channel_inactive" });
      await this.connect(trace);
      activeSessionId = await this.initializeAndLoad(sessionId, trace);
      // 重连后会话是重新 load 出来的，模型会回到云端默认，这里再钉一次
      await this.setModel(activeSessionId, trace);
    }
    const turn = {
      emit,
      textChunks: 0,
      sources: new Set(),
      updateTypes: new Set(),
      usage: null,
      authRequired: false,
      authDetails: null,
      trace
    };
    this.activeTurn = turn;
    try {
      const result = await this.rpc(
        "session/prompt",
        { sessionId: activeSessionId, prompt: contentParts },
        this.promptTimeoutMs,
        trace
      );
      if (turn.authRequired) {
        throw new WorkBuddyError(
          "WorkBuddy Runtime 内部认证未完成。无需在对话中输入 /login；请由服务端注入中国版环境和企业 OAuth 令牌后重新创建会话。",
          502,
          "RUNTIME_AUTH_REQUIRED",
          turn.authDetails
        );
      }
      if (turn.textChunks === 0 && this.noTextGraceMs > 0) {
        await new Promise(resolve => setTimeout(resolve, this.noTextGraceMs));
      }
      if (turn.textChunks === 0) {
        const received = [...turn.updateTypes].slice(0, 8).join("、") || "无 session/update 通知";
        trace?.event("acp.prompt.no_text", "error", {
          receivedUpdateTypes: [...turn.updateTypes].slice(0, 8),
          notificationAlive: this.notificationAlive
        });
        this.notificationAbort?.abort();
        this.notificationAlive = false;
        throw new WorkBuddyError(
          `WorkBuddy 已结束本轮，但未返回可显示文本（收到：${received}）。系统将在下一次提问时重连专家会话。`,
          502,
          "ACP_NO_TEXT"
        );
      }
      trace?.event("acp.prompt.completed", "success", {
        stopReason: result.stopReason || "end_turn",
        textChunks: turn.textChunks,
        textSources: [...turn.sources],
        updateTypes: [...turn.updateTypes].slice(0, 12)
      });
      return { stopReason: result.stopReason || "end_turn", usage: turn.usage || null };
    } finally {
      if (this.activeTurn === turn) this.activeTurn = null;
    }
  }

  async close() {
    this.closed = true;
    this.notificationAlive = false;
    this.notificationAbort?.abort();
    if (!this.connectionId) return;
    try {
      await fetchHeadersWithTimeout(
        this.fetchImpl,
        this.url,
        {
          method: "DELETE",
          headers: this.authHeaders({ "Acp-Connection-Id": this.connectionId })
        },
        8_000,
        "关闭 WorkBuddy ACP 连接超时。"
      );
    } catch {
      // Runtime cleanup below remains the authoritative release operation.
    }
  }
}

// 演示模式下的逐批占位正文。刻意做成「有章标题、有表格、有缺数据标记」的样子，
// 好让合并与体检逻辑真的被跑到，而不是拿一条空字符串蒙混过去。
function mockBatchBody(batch) {
  const blocks = [];
  for (const chapter of batch.chapters) {
    const no = toChineseNumber(chapter.order);
    blocks.push([
      `# 第${no}章：${chapter.title}`,
      "",
      "## 一、本章要点",
      "",
      `本章围绕「${chapter.title}」展开。当前为本地演示内容，用于验证分章拼装与排版链路；接入真实专家后，由专家按模式口径改写。`,
      "",
      "深度分析：企业的经营质量不取决于单一指标，而在于收入结构、客户黏性与现金转换三者的匹配程度。",
      "",
      "## 二、关键数据",
      "",
      "| 项目 | 本期 | 上期 | 说明 |",
      "| --- | --- | --- | --- |",
      "| 营业收入 | 待核 | 待核 | 缺原始凭证 |",
      "| 毛利率 | 暂无法测算 | 暂无法测算 | 待补充成本明细 |",
      "",
      "## 三、判读约定",
      "",
      "本表缺数据处统一标注为「待核」或「暂无法测算」，含义见报告说明页。",
      ""
    ].join("\n"));
  }
  return [blocks.join("\n")];
}

function buildMockReply(prompt, turn, profile, context, options = {}) {
  if (profile === "market") return buildMarketMockReply(prompt, turn, context, options);
  if (turn === 1 || prompt.includes("诊断数据摘要")) {
    return [
      "已接收本次五步身家诊断摘要。我会把它作为顾问初筛材料，而不是重新让您填写一遍。\n\n",
      "初步判断应先核对三件事：第一，要求回报率的三项来源是否完整；第二，未来刚性支出与可投入本金是否匹配；第三，低于要求回报率的资产是否同时承担流动性、使用或情感功能。\n\n",
      "为了进入深度诊断，请先补充一个当前摘要中看不到的信息：未来三年内，是否存在未录入的企业增资、税务、医疗或家族成员安排等大额刚性支出？"
    ];
  }
  return [
    "我已经记录这项补充。下一步会把它放回现金流时间轴，复核要求回报率与流动性安全边界，",
    "再按“先保支付能力、再修复低效资产、最后讨论长期传承结构”的顺序形成顾问复核清单。"
  ];
}

// 市场专员的演示回复：只讲市场研究口径，绝不混入身家诊断话术。
// 本地演示时用来验证「提问 → 回答 → 导出报告」整条链路。
function buildMarketMockReply(prompt, turn, context, options = {}) {
  // 分章生成的演示分支：目录探测回一份固定章节表，逐批改写回可读的占位正文，
  // 用来在本地把「探章节 → 分批 → 合并 → 体检 → 排版出 docx」整条链跑通。
  if (options.kind === "outline") {
    return [
      "第一章：公司与赛道概览\n第二章：商业模式与收入结构\n第三章：股权结构与公司治理\n",
      "第四章：财务表现与成长质量\n第五章：竞争壁垒与关键风险\n第六章：证据缺口与尽调清单\n篇幅：96"
    ];
  }
  if (options.kind === "batch" && options.batch) {
    return mockBatchBody(options.batch);
  }

  const reportType = context && context.reportType === "unlisted"
    ? "非上市公司报告润览"
    : "上市公司报告润览";
  const question = String(prompt || "")
    .replace(/\[已上传附件：[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);

  if (turn <= 1) {
    return [
      "当前是本地演示模式，尚未接入真实 WorkBuddy 专家。下面给出的是用于验证导出流程的示例结构，接入后由专家按所选口径输出完整底稿。\n\n",
      question ? `已记录你的需求：${question}\n\n` : "",
      `一、标的与赛道概览（${reportType}）\n示例：主营业务、所处环节、下游需求与竞争格局。\n\n`,
      "二、商业模式与收入结构\n示例：产品与客户构成、区域分布、定价方式与议价能力。\n\n",
      "三、财务质量与关键指标\n示例：收入增速、毛利率、经营现金流与应收账款周转。\n\n",
      "四、估值与同业对比\n示例：可比公司区间、当前折溢价与隐含假设。\n\n",
      "五、核心风险与证据缺口\n示例：客户集中度、政策变动、尚未取得的原始材料。\n\n",
      "六、下一步深研任务清单\n示例：调取近三年年报、访谈渠道方、核对产能与在手订单。\n\n",
      "如需真实输出，请把 WORKBUDDY_MOCK 设为 false 并配置市场专员专家的 Manifest ID。"
    ].join("");
  }
  return [
    question ? `已记录这条补充：${question}\n\n` : "已记录这条补充。\n\n",
    "下一步会按「先校验证据、再给结论」的顺序更新底稿：先把新增信息落到对应章节，再重算关键指标，",
    "最后把仍未闭合的信息缺口单列成待办，避免用推测填满结论。"
  ].join("");
}

/**
 * 从云端 usage 里提取可记账的 token 数。拿不到就返回 null，交给估算兜底。
 * 实测一条 usage_update 长这样（2026-11-30）：
 * { inputTokens: 19431, outputTokens: 3, cachedReadTokens: 0, model: "glm-5.3-flash",
 *   cost: { amount: 0, currency: "USD" }, size: 200000 }
 * cost 恒为 0，说明积分不在这里折算，只能拿 token 自己算。
 */
export function pickAcpUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const num = value => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Number(value) : 0);
  const inputTokens = num(raw.inputTokens);
  const outputTokens = num(raw.outputTokens);
  if (!inputTokens && !outputTokens) return null;
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens: num(raw.cachedReadTokens),
    requests: num(raw.requests) || 1,
    model: typeof raw.model === "string" ? raw.model : ""
  };
}

/**
 * 把前端传来的截图转成 ACP 的 image 内容块。
 * 只认 png/jpeg/webp，单张 base64 上限 4MB，一次最多 3 张——再多模型也看不过来，
 * 而且每一张都按图片 token 计费，没必要让用户一次贴十张。
 */
export function buildImageParts(images) {
  if (!Array.isArray(images) || !images.length) return undefined;
  const ALLOWED = new Set(["image/png", "image/jpeg", "image/webp"]);
  const parts = [];
  for (const image of images.slice(0, 3)) {
    const mimeType = String(image?.mimeType || "").toLowerCase();
    const data = String(image?.data || "");
    if (!ALLOWED.has(mimeType) || !data) continue;
    if (data.length > 4 * 1024 * 1024) continue;
    parts.push({ type: "image", mimeType, data });
  }
  return parts.length ? parts : undefined;
}

export function createWealthAgentService({
  env = process.env,
  fetchImpl = globalThis.fetch,
  diagnostics = createDiagnosticStore(),
  // 用量台账：官方没有计费接口，只能自己记「打了几次云端、发了多少字节、写回多少字」。
  usageLedger = createUsageLedger({ filePath: env && env.MARKET_USAGE_LEDGER })
} = {}) {
  const workbuddyApiKey = env.WORKBUDDY_API_KEY || "";
  const codebuddyApiKey = env.CODEBUDDY_API_KEY || "";
  const config = {
    apiKey: workbuddyApiKey || codebuddyApiKey,
    credentialSource: workbuddyApiKey ? "WORKBUDDY_API_KEY" : codebuddyApiKey ? "CODEBUDDY_API_KEY" : "none",
    credentialConflict: Boolean(workbuddyApiKey && codebuddyApiKey && workbuddyApiKey !== codebuddyApiKey),
    workbuddyCredentialLength: workbuddyApiKey.length,
    codebuddyCredentialLength: codebuddyApiKey.length,
    clientId: env.WORKBUDDY_CLIENT_ID || "",
    clientSecret: env.WORKBUDDY_CLIENT_SECRET || "",
    tokenUrl: env.WORKBUDDY_TOKEN_URL || DEFAULT_TOKEN_URL,
    oauthScope: env.WORKBUDDY_OAUTH_SCOPE || "",
    apiBase: (env.WORKBUDDY_API_BASE || DEFAULT_API_BASE).replace(/\/$/, ""),
    sourceApp: env.WORKBUDDY_SOURCE_APP || "dreamworks-succession-main",
    internetEnvironment: env.WORKBUDDY_INTERNET_ENVIRONMENT || "internal",
    agentId: env.WORKBUDDY_AGENT_ID || DEFAULT_AGENT_ID,
    agentName: env.WORKBUDDY_AGENT_NAME || DEFAULT_AGENT_NAME,
    mock: parseBoolean(env.WORKBUDDY_MOCK),
    // 本地演示时的模拟回复口径：wealth = 身家诊断，market = 市场专员
    mockProfile: (env.WORKBUDDY_MOCK_PROFILE || "wealth").trim().toLowerCase(),
    acpMode: env.WORKBUDDY_ACP_MODE || "default",
    // 指定本轮会话用哪个模型（ACP session/set_model）。留空则听云端默认（auto）。
    // 云端会按任务自动挑模型，实测市场专员被分到 glm-5.3-flash；
    // 研报改写要稳定口径，所以市场侧在 server.js 里显式钉成 deepseek-v4.1-flash。
    modelId: (env.WORKBUDDY_MODEL_ID || "").trim(),
    // 专家规则注入开关：默认开；设成 off 则完全不注入（真专家发布后用它关掉）。
    reportSpecEnabled: String(env.MARKET_REPORT_SPEC || "").trim().toLowerCase() !== "off",
    runtimeTimeoutMs: safeNumber(env.WORKBUDDY_RUNTIME_TIMEOUT_MS, 50_000),
    rpcTimeoutMs: safeNumber(env.WORKBUDDY_RPC_TIMEOUT_MS, 60_000),
    // 一轮对话（简版一次性生成）的超时。原来写死 180 秒：简版正文动辄十万字，
    // 生成到一半就被判超时，访客拿到的是半截报告且看不出被截断。放宽到 10 分钟。
    promptTimeoutMs: safeNumber(env.WORKBUDDY_PROMPT_TIMEOUT_MS, 600_000),
    noTextGraceMs: safeNumber(env.WORKBUDDY_NO_TEXT_GRACE_MS, 1_200),
    sessionTtlMs: safeNumber(env.WORKBUDDY_SESSION_TTL_MS, SESSION_TTL_MS),
    // 市场专员会把底稿正文注入 prompt，默认放宽到 8MB；身家诊断仍保持 20KB。
    // 封面图片不再注入（见 market-file-channel.js），但大研报底稿文本本身可能逼近 1MB，
    // 加上专家规则与分批改写，4MB 偏紧，提到 8MB 更稳。
    maxPromptBytes: safeNumber(
      env.WORKBUDDY_MAX_PROMPT_BYTES,
      String(env.WORKBUDDY_MOCK_PROFILE || "wealth").trim().toLowerCase() === "market" ? 8 * 1024 * 1024 : MAX_PROMPT_BYTES
    )
  };
  const fileChannel = createMarketFileChannel({ env });
  const sessions = new Map();
  let oauthToken = null;

  function diagnosticMetadata() {
    return {
      integrationRevision: "runtime-oauth-diagnostics-v5",
      nodeVersion: process.version,
      mode: config.mock ? "mock" : "live",
      authMode: authMode(),
      agentId: config.agentId,
      agentName: config.agentName,
      sourceApp: config.sourceApp,
      apiBaseHost: safeHost(config.apiBase),
      tokenEndpointHost: safeHost(config.tokenUrl),
      internetEnvironment: config.internetEnvironment,
      credentialSource: config.credentialSource,
      credentialLength: config.apiKey.length,
      credentialConflict: config.credentialConflict,
      workbuddyCredentialLength: config.workbuddyCredentialLength,
      codebuddyCredentialLength: config.codebuddyCredentialLength,
      oauthClientConfigured: Boolean(config.clientId && config.clientSecret)
    };
  }

  function authMode() {
    if (config.mock) return "mock";
    if (config.clientId && config.clientSecret) return "oauth";
    if (config.apiKey) return "api-key";
    return "none";
  }

  function status() {
    const currentAuthMode = authMode();
    const runtimeSecretConfigured = Boolean(config.apiKey);
    return {
      configured: currentAuthMode !== "none" && (config.mock || runtimeSecretConfigured),
      mode: config.mock ? "mock" : "live",
      authMode: currentAuthMode,
      runtimeSecretConfigured,
      credentialDiagnostics: {
        source: config.credentialSource,
        length: config.apiKey.length,
        duplicateConflict: config.credentialConflict,
        workbuddyLength: config.workbuddyCredentialLength,
        codebuddyLength: config.codebuddyCredentialLength
      },
      runtimeNetworkEnvironment: config.internetEnvironment,
      integrationRevision: "runtime-oauth-diagnostics-v5",
      agentId: config.agentId,
      agentName: config.agentName,
      sourceApp: config.sourceApp,
      // 钉住的模型；空串表示听云端默认（auto）。实际生效的模型以用量台账里记的为准。
      model: config.modelId || "auto"
    };
  }

  function assertConfigured() {
    if (authMode() === "none") {
      throw new WorkBuddyError(
        "AI 专家尚未配置，请设置企业 OAuth 凭据或 WORKBUDDY_API_KEY。",
        503,
        "NOT_CONFIGURED"
      );
    }
    if (!config.mock && !config.apiKey) {
      throw new WorkBuddyError(
        `${config.agentName} Runtime 缺少必需的 WORKBUDDY_API_KEY。`,
        503,
        "RUNTIME_SECRET_NOT_CONFIGURED"
      );
    }
  }

  async function getBearerToken({ forceRefresh = false, trace } = {}) {
    if (authMode() === "api-key") return config.apiKey;
    if (authMode() !== "oauth") {
      throw new WorkBuddyError("缺少 WorkBuddy 认证凭据。", 503, "NOT_CONFIGURED");
    }
    if (!forceRefresh && oauthToken && oauthToken.expiresAt > Date.now() + 60_000) {
      trace?.event("oauth.token.cache", "success", {
        cacheHit: true,
        expiresInMs: oauthToken.expiresAt - Date.now()
      });
      return oauthToken.value;
    }

    const finish = trace?.span("oauth.token.request", {
      endpointHost: safeHost(config.tokenUrl),
      grantType: "client_credentials",
      clientIdConfigured: Boolean(config.clientId),
      clientSecretConfigured: Boolean(config.clientSecret),
      forceRefresh
    });

    const form = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: config.clientId,
      client_secret: config.clientSecret
    });
    if (config.oauthScope) form.set("scope", config.oauthScope);
    let response;
    try {
      response = await fetchHeadersWithTimeout(
        fetchImpl,
        config.tokenUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json"
          },
          body: form.toString()
        },
        20_000,
        "获取 CodeBuddy 企业访问令牌超时。"
      );
    } catch (error) {
      finish?.("error", { errorCode: error.code || "FETCH_ERROR", message: error.message });
      throw error;
    }
    let payload;
    try {
      ({ payload } = await readJsonResponse(response));
    } catch (error) {
      finish?.("error", { httpStatus: response.status, errorCode: error.code, message: error.message });
      throw error;
    }
    if (!response.ok || typeof payload.access_token !== "string" || !payload.access_token) {
      finish?.("error", {
        httpStatus: response.status,
        providerCode: payload.code || payload.error || null,
        providerMessage: sanitizeProviderMessage(payload, "OAuth token response did not contain access_token")
      });
      throw new WorkBuddyError(
        sanitizeProviderMessage(payload, "CodeBuddy 企业 OAuth 认证失败，请检查 Client ID 和 Client Secret。"),
        502,
        "OAUTH_TOKEN_ERROR"
      );
    }
    const expiresIn = Math.max(120, safeNumber(payload.expires_in, 3600));
    oauthToken = {
      value: payload.access_token,
      expiresAt: Date.now() + expiresIn * 1000
    };
    finish?.("success", {
      httpStatus: response.status,
      expiresInSeconds: expiresIn,
      credentialLength: payload.access_token.length
    });
    return oauthToken.value;
  }

  async function apiRequest(path, options = {}, allowAuthRetry = true, trace) {
    const bearerToken = await getBearerToken({ trace });
    const method = options.method || "GET";
    const safePath = diagnosticApiPath(path);
    const finish = trace?.span("workbuddy.api.request", {
      method,
      path: safePath,
      endpointHost: safeHost(config.apiBase),
      authMode: authMode()
    });
    let response;
    try {
      response = await fetchHeadersWithTimeout(
        fetchImpl,
        `${config.apiBase}${path}`,
        {
          ...options,
          headers: {
            Authorization: `Bearer ${bearerToken}`,
            "X-Source-App": config.sourceApp,
            "Content-Type": "application/json",
            ...(options.headers || {})
          }
        },
        20_000,
        "连接 WorkBuddy Runtime API 超时。"
      );
    } catch (error) {
      finish?.("error", { errorCode: error.code || "FETCH_ERROR", message: error.message });
      throw error;
    }
    if (response.status === 401 && authMode() === "oauth" && allowAuthRetry) {
      finish?.("warning", { httpStatus: 401, action: "refresh_oauth_and_retry" });
      oauthToken = null;
      await getBearerToken({ forceRefresh: true, trace });
      return apiRequest(path, options, false, trace);
    }
    let payload;
    let rawText;
    try {
      ({ payload, rawText } = await readJsonResponse(response));
    } catch (error) {
      finish?.("error", { httpStatus: response.status, errorCode: error.code, message: error.message });
      throw error;
    }
    if (!response.ok || (payload.code != null && payload.code !== 0)) {
      finish?.("error", {
        httpStatus: response.status,
        providerCode: payload.code ?? null,
        providerRequestId: payload.requestId || null,
        providerMessage: sanitizeProviderMessage(payload, "Runtime API failure")
      });
      throw new WorkBuddyError(
        sanitizeProviderMessage(payload, `WorkBuddy Runtime API 请求失败（HTTP ${response.status}）。`),
        response.status === 401 || response.status === 403 ? 502 : 502,
        "RUNTIME_API_ERROR",
        {
          method,
          path: safePath,
          httpStatus: response.status,
          providerCode: payload.code ?? null,
          providerRequestId: payload.requestId || null
        }
      );
    }
    finish?.("success", {
      httpStatus: response.status,
      providerCode: payload.code ?? 0,
      providerRequestId: payload.requestId || null
    });
    return { data: payload.data || {}, rawText };
  }

  async function waitForRuntime(runtimeId, initialData, trace) {
    let runtime = initialData;
    const deadline = Date.now() + config.runtimeTimeoutMs;
    let attempts = 0;
    while (runtime?.status !== "RUNNING") {
      attempts += 1;
      trace?.event("runtime.status", "info", { status: runtime?.status || "unknown", pollAttempt: attempts });
      if (runtime?.status === "FAILED") {
        throw new WorkBuddyError("WorkBuddy Runtime 初始化失败。", 502, "RUNTIME_FAILED");
      }
      if (Date.now() >= deadline) {
        throw new WorkBuddyError("WorkBuddy Runtime 仍在初始化，请稍后重试。", 504, "RUNTIME_START_TIMEOUT");
      }
      await new Promise(resolve => setTimeout(resolve, 1_200));
      runtime = (await apiRequest(`/runtimes/${encodeURIComponent(runtimeId)}`, { method: "GET" }, true, trace)).data;
    }
    trace?.event("runtime.status", "success", { status: "RUNNING", pollAttempts: attempts });
    return runtime;
  }

  async function createLiveSession(trace) {
    trace?.event("runtime.configuration", config.credentialConflict ? "warning" : "info", {
      credentialSource: config.credentialSource,
      credentialLength: config.apiKey.length,
      duplicateCredentialConflict: config.credentialConflict,
      workbuddyCredentialLength: config.workbuddyCredentialLength,
      codebuddyCredentialLength: config.codebuddyCredentialLength,
      internetEnvironment: config.internetEnvironment,
      agentId: config.agentId,
      sourceApp: config.sourceApp
    });
    const runtimeAuthToken = authMode() === "oauth" ? await getBearerToken({ trace }) : "";
    const manifest = {
      id: config.agentId,
      name: config.agentName,
      manifestVersion: "1.0",
      useWorkspaceRoot: true
    };
    // OAuth authenticates the web service to the Runtime control plane, while
    // the published expert requires CODEBUDDY_API_KEY inside its private sandbox.
    manifest.secrets = [{ key: "CODEBUDDY_API_KEY", value: config.apiKey }];
    if (runtimeAuthToken) {
      manifest.secrets.push({ key: "CODEBUDDY_AUTH_TOKEN", value: runtimeAuthToken });
    }
    manifest.envs = [
      { key: "CODEBUDDY_INTERNET_ENVIRONMENT", value: config.internetEnvironment }
    ];
    const created = await apiRequest("/runtimes", {
      method: "POST",
      body: JSON.stringify({
        runtimeName: `dreamworks-wealth-${Date.now()}-${randomUUID().slice(0, 8)}`,
        visibility: "PRIVATE",
        agentManifest: manifest,
        metadata: { source: "wealth-diagnosis", experience: "main-test" }
      })
    }, true, trace);
    const runtimeId = extractRuntimeId(created.rawText, { data: created.data });
    if (!runtimeId) throw new WorkBuddyError("WorkBuddy 未返回 Runtime ID。", 502, "RUNTIME_ID_MISSING");
    trace?.event("runtime.created", "success", {
      runtimeIdPresent: true,
      initialStatus: created.data?.status || "unknown"
    });
    const runtime = await waitForRuntime(runtimeId, created.data, trace);
    const acpLink = runtime?.links?.acpLink;
    if (!acpLink?.url || !acpLink?.token) {
      throw new WorkBuddyError("WorkBuddy Runtime 已启动，但未返回 ACP 连接信息。", 502, "ACP_LINK_MISSING");
    }
    const acp = new AcpConnection({
      url: acpLink.url,
      token: acpLink.token,
      fetchImpl,
      rpcTimeoutMs: config.rpcTimeoutMs,
      noTextGraceMs: config.noTextGraceMs,
      promptTimeoutMs: config.promptTimeoutMs,
      modelId: config.modelId
    });
    await acp.connect(trace);
    const acpSessionId = await acp.initializeAndLoad(runtimeId, trace);
    await acp.setMode(acpSessionId, config.acpMode, trace);
    await acp.setModel(acpSessionId, trace);
    return { runtimeId, acpSessionId, acp };
  }

  async function createSession(context, suppliedTrace) {
    const trace = suppliedTrace || diagnostics.start("wealth-agent.session.create", diagnosticMetadata());
    const ownsTrace = !suppliedTrace;
    try {
      assertConfigured();
      if (!context || typeof context !== "object" || Array.isArray(context)) {
        throw new WorkBuddyError("缺少可供专家分析的会话上下文。", 400, "INVALID_CONTEXT");
      }
      const contextBytes = byteLength(context);
      trace.event("diagnosis.context.validated", "success", {
        byteLength: contextBytes,
        schemaVersion: context.schemaVersion || "unspecified",
        namesRemoved: context.privacy?.namesRemoved ?? context.namesRemoved ?? null
      });
      if (contextBytes > MAX_CONTEXT_BYTES) {
        throw new WorkBuddyError("会话上下文过大，请精简后重试。", 413, "CONTEXT_TOO_LARGE", {
          byteLength: contextBytes,
          limitBytes: MAX_CONTEXT_BYTES
        });
      }
      const publicId = randomUUID();
      const record = config.mock
        ? { publicId, mock: true, turn: 0, createdAt: Date.now(), lastUsedAt: Date.now(), context }
        : { publicId, ...(await createLiveSession(trace)), createdAt: Date.now(), lastUsedAt: Date.now(), context };
      record.files = [];
      sessions.set(publicId, record);
      trace.event("session.registered", "success", {
        publicSessionIdPresent: true,
        runtimeIdPresent: Boolean(record.runtimeId),
        mode: config.mock ? "mock" : "live"
      });
      if (ownsTrace) trace.finish("success");
      return { sessionId: publicId, agentName: config.agentName, mode: config.mock ? "mock" : "live" };
    } catch (error) {
      if (ownsTrace) trace.fail(error);
      throw error;
    }
  }

  // 上传端点把文件清单交给会话记录；prompt 时再组装成专家可读的文本。
  async function attachFiles(publicId, manifest, suppliedTrace) {
    const trace = suppliedTrace || diagnostics.start("wealth-agent.session.attach-files", {
      ...diagnosticMetadata(),
      publicSessionIdPresent: Boolean(publicId)
    });
    const ownsTrace = !suppliedTrace;
    try {
      const record = sessions.get(publicId);
      if (!record) throw new WorkBuddyError("专家会话已过期，请重新进入。", 404, "SESSION_NOT_FOUND");
      record.files = Array.isArray(manifest?.files) ? manifest.files : [];
      record.lastUsedAt = Date.now();
      trace.event("session.files.attached", "success", { fileCount: record.files.length });
      if (ownsTrace) trace.finish("success");
      return { ok: true, fileCount: record.files.length };
    } catch (error) {
      if (ownsTrace) trace.fail(error);
      throw error;
    }
  }

  /**
   * 把 record.usage 里攒的计数写进台账。台账只记事实（调用次数、输入字节、
   * 输出字数、耗时）加上据此估算的 token，用来回答「这份报告大概扣了多少」。
   */
  async function ledgerWrite(record, extra = {}) {
    if (!usageLedger || typeof usageLedger.record !== "function") return null;
    const usage = record?.usage || {};
    let mode = extra.mode || "";
    if (!mode) {
      try { mode = resolveReportMode(record?.context) || ""; } catch (error) { mode = ""; }
    }
    return usageLedger.record({
      kind: extra.kind || "unknown",
      mode,
      ok: extra.ok !== false,
      calls: usage.calls || 0,
      inputBytes: usage.inputBytes || 0,
      outputChars: usage.outputChars || 0,
      durationMs: usage.durationMs || 0,
      // 云端报过用量就写真实值，否则留空由台账估算
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cachedReadTokens: usage.cachedReadTokens,
      tokenSource: usage.tokenSource === "cloud" ? "cloud" : "estimate",
      model: usage.model || "",
      outputText: extra.outputText || "",
      chapters: extra.chapters || 0,
      batches: extra.batches || 0,
      traceId: extra.trace?.traceId || "",
      error: extra.error || ""
    });
  }

  async function prompt(publicId, text, emit, suppliedTrace, options = {}) {
    const trace = suppliedTrace || diagnostics.start("wealth-agent.session.prompt", {
      ...diagnosticMetadata(),
      publicSessionIdPresent: Boolean(publicId)
    });
    const ownsTrace = !suppliedTrace;
    try {
      const record = sessions.get(publicId);
      if (!record) throw new WorkBuddyError("专家会话已过期，请重新进入。", 404, "SESSION_NOT_FOUND");
      if (typeof text !== "string" || !text.trim()) {
        throw new WorkBuddyError("请输入要咨询的问题。", 400, "EMPTY_PROMPT");
      }
      // 每轮对话单独记一行台账，方便对账「这次追问又花了多少」
      record.usage = { calls: 0, inputBytes: 0, outputChars: 0, durationMs: 0 };
      const imageParts = buildImageParts(options.images);
      try {
        // 带截图的追问不重发底稿：底稿和刚生成的正文都在同一会话的历史里，
        // 再灌一遍几十 KB 纯属白烧 token。
        const result = await runTurn(record, text, emit, trace, {
          withEnvelope: options.withEnvelope ?? !imageParts,
          imageParts
        });
        if (ownsTrace) trace.finish("success", { stopReason: result.stopReason || "end_turn" });
        await ledgerWrite(record, { kind: "chat", ok: true, trace });
        return result;
      } catch (error) {
        await ledgerWrite(record, { kind: "chat", ok: false, error: error.message, trace });
        throw error;
      }
    } catch (error) {
      if (ownsTrace) trace.fail(error);
      throw error;
    }
  }

  /**
   * 一轮对话的完整执行：拼附件清单、注入规则、量体积、走 ACP 或 mock。
   * options.withEnvelope === false 时不重发附件正文——分章的第二批以后用，
   * 底稿已经在同一个 ACP 会话的历史里，重发几十 KB 只是白烧 token。
   */
  async function runTurn(record, text, emit, trace, options = {}) {
    const withEnvelope = options.withEnvelope !== false;
    // 演示模式保持对话干净；真实专家必须收到 workspace 清单与文件内容。
    const envelope = (record.mock || !withEnvelope)
      ? text.trim()
      : await fileChannel.buildPromptEnvelope(text.trim(), {
        sessionId: record.publicId,
        workspace: "/workspace",
        files: record.files || []
      });

    // 专家规则注入：云端智能体拿不到本地专家包的 skills，由服务端把规则原文
    // 拼在提示词最前面。每个会话只拼一次，后续轮次靠 ACP 会话历史带着走。
    // 等真专家发布上线后，把 MARKET_REPORT_SPEC 设成 off 即可关掉。
    let outgoing = envelope;
    let specMeta = null;
    if (!record.mock && !record.specInjected && config.reportSpecEnabled) {
      try {
        specMeta = buildReportSpec(record.context);
      } catch (error) {
        specMeta = { mode: "", text: "", bytes: 0, error: error.message };
      }
      if (specMeta?.text) {
        outgoing = `${specMeta.text}\n\n---\n\n${envelope}`;
        record.specInjected = true;
      }
    }

    const promptBytes = byteLength(outgoing);
    if (promptBytes > config.maxPromptBytes) {
      throw new WorkBuddyError("本次输入与附件内容过大，请精简问题或分批上传底稿。", 413, "PROMPT_TOO_LARGE", {
        byteLength: promptBytes,
        limitBytes: config.maxPromptBytes
      });
    }
    trace.event("prompt.validated", "success", {
      byteLength: promptBytes,
      fileCount: (record.files || []).length,
      mock: Boolean(record.mock),
      runtimeIdPresent: Boolean(record.runtimeId),
      reportSpecMode: specMeta?.mode || "",
      reportSpecBytes: specMeta?.bytes || 0,
      reportSpecError: specMeta?.error || "",
      turnKind: options.kind || "chat",
      withEnvelope
    });
    record.lastUsedAt = Date.now();
    const turnStartedAt = Date.now();
    const usage = record.usage || (record.usage = { calls: 0, inputBytes: 0, outputChars: 0, durationMs: 0 });

    if (record.mock) {
      record.turn += 1;
      const reply = buildMockReply(text, record.turn, config.mockProfile, record.context, options);
      const chunks = Array.isArray(reply) ? reply : [String(reply ?? "")];
      emit({ type: "status", text: `${config.agentName}正在分析…` });
      let mockChars = 0;
      for (const chunk of chunks) {
        await new Promise(resolve => setTimeout(resolve, 12));
        emit({ type: "text", text: chunk });
        mockChars += String(chunk).length;
      }
      usage.calls += 1;
      usage.inputBytes += promptBytes;
      usage.outputChars += mockChars;
      usage.durationMs += Date.now() - turnStartedAt;
      trace.event("mock.prompt.completed", "success", { turn: record.turn, textChunks: chunks.length });
      return { stopReason: "end_turn" };
    }
    // 数一下写回来多少字：ACP 只回 stopReason，正文是从 emit 的 text 事件里过的，
    // 所以在这里顺手掐一次字数，用来估输出 token。
    let outputChars = 0;
    const tappedEmit = event => {
      if (event && event.type === "text" && typeof event.text === "string") outputChars += event.text.length;
      emit(event);
    };
    try {
      const result = await record.acp.prompt(record.acpSessionId, outgoing, tappedEmit, trace, {
        parts: options.imageParts
      });
      usage.calls += 1;
      usage.inputBytes += promptBytes;
      usage.outputChars += outputChars;
      // 云端有报用量就用真实 token，报不出来才靠字节/字数估算
      const real = pickAcpUsage(result?.usage);
      if (real) {
        usage.inputTokens = (usage.inputTokens || 0) + real.inputTokens;
        usage.outputTokens = (usage.outputTokens || 0) + real.outputTokens;
        usage.cachedReadTokens = (usage.cachedReadTokens || 0) + real.cachedReadTokens;
        usage.model = real.model || usage.model || "";
        usage.tokenSource = "cloud";
      }
      return result;
    } finally {
      usage.durationMs += Date.now() - turnStartedAt;
    }
  }

  /**
   * 分章生成整篇报告。详细版八九十页写不进一次 180 秒的调用，所以：
   * ① 先探底稿章节 → ② 按章节分批 → ③ 逐批改写（每批一次调用）→ ④ 合并 + 全文体检。
   * 进度通过 emit 的 status 事件推给前端，正文按批下发。
   */
  async function composeSession(publicId, options, emit, suppliedTrace) {
    const trace = suppliedTrace || diagnostics.start("wealth-agent.session.compose", {
      ...diagnosticMetadata(),
      publicSessionIdPresent: Boolean(publicId)
    });
    const ownsTrace = !suppliedTrace;
    let activeRecord = null;
    try {
      const record = sessions.get(publicId);
      if (!record) throw new WorkBuddyError("专家会话已过期，请重新进入。", 404, "SESSION_NOT_FOUND");
      if (!record.mock && !record.acp) {
        throw new WorkBuddyError("会话尚未建立，无法分章生成。", 409, "SESSION_NOT_READY");
      }
      activeRecord = record;
      // 一次分章是一笔完整花费，计数从零开始，最后整体落一行台账
      record.usage = { calls: 0, inputBytes: 0, outputChars: 0, durationMs: 0 };

      const mode = resolveReportMode(record.context) || String(options?.mode || "").toUpperCase();
      if (!mode) throw new WorkBuddyError("未指定报告模式，无法分章生成。", 400, "MODE_REQUIRED");

      const collect = [];
      /** 目录探测那轮只收不转（它是元数据，不是正文）；逐批改写那轮既收也转，前端边写边显示。 */
      const makeSink = forwardText => event => {
        if (event?.type === "text") {
          collect.push(event.text);
          if (forwardText) emit({ type: "delta", text: event.text });
        } else {
          emit(event);
        }
      };
      const takeText = () => collect.splice(0, collect.length).join("");

      // ① 探章节
      emit({ type: "stage", stage: "outline", text: "正在读取底稿章节结构…" });
      await runTurn(record, buildOutlineInstruction(), makeSink(false), trace, { kind: "outline" });
      const outlineRaw = takeText();
      const { chapters, pages } = parseOutline(outlineRaw);
      trace.event("compose.outline", chapters.length ? "success" : "warning", {
        chapterCount: chapters.length,
        pages
      });
      if (!chapters.length) {
        throw new WorkBuddyError(
          "没能从底稿里读出章节结构。请确认上传的是带章节标题的研报底稿，或改用一次性生成。",
          422,
          "OUTLINE_UNPARSABLE",
          { rawPreview: outlineRaw.slice(0, 400) }
        );
      }

      // ② 分批
      const batches = planBatches(chapters, { maxBatches: options?.maxBatches });
      const pagesPerChapter = pages > 0 ? Math.max(1, Math.round(pages / chapters.length)) : 0;
      emit({
        type: "stage",
        stage: "plan",
        text: `底稿共 ${chapters.length} 章，分 ${batches.length} 批改写。`,
        chapterCount: chapters.length,
        batchCount: batches.length
      });

      // ③ 逐批改写
      const parts = [];
      for (const batch of batches) {
        const label = `第 ${batch.index + 1}/${batch.total} 批：${batch.label}`;
        emit({ type: "stage", stage: "batch", text: `正在改写${label}`, index: batch.index + 1, total: batch.total });
        collect.length = 0;
        // 第一批带附件正文，之后靠会话历史，不重复灌底稿。
        await runTurn(record, buildBatchInstruction(batch, { pagesPerChapter }), makeSink(true), trace, {
          kind: "batch",
          batch,
          withEnvelope: batch.index === 0
        });
        const text = takeText();
        if (!text.trim()) {
          throw new WorkBuddyError(
            `${label} 没有返回内容，分章生成中断。`,
            502,
            "BATCH_EMPTY",
            { batch: batch.index + 1 }
          );
        }
        parts.push(text);
        emit({ type: "batch", index: batch.index + 1, total: batch.total, chars: text.length });
      }

      // ④ 合并 + 体检
      const markdown = assembleReport(parts);
      const report = inspectReport(markdown, { mode });
      trace.event("compose.assembled", report.ok ? "success" : "warning", {
        chars: report.stats.chars,
        chapters: report.stats.chapters,
        tables: report.stats.tables,
        issues: report.issues.length
      });
      if (ownsTrace) trace.finish("success", { chapters: report.stats.chapters, batches: batches.length });
      await ledgerWrite(record, {
        kind: "compose",
        mode,
        ok: true,
        chapters: report.stats.chapters,
        batches: batches.length,
        trace
      });
      return {
        mode,
        markdown,
        inspection: report,
        chapters,
        batches: batches.map(batch => ({ label: batch.label, count: batch.chapters.length })),
        pages
      };
    } catch (error) {
      if (activeRecord) {
        await ledgerWrite(activeRecord, { kind: "compose", ok: false, error: error.message, trace });
      }
      if (ownsTrace) trace.fail(error);
      throw error;
    }
  }


  async function closeSession(publicId, suppliedTrace) {
    const trace = suppliedTrace || diagnostics.start("wealth-agent.session.close", diagnosticMetadata());
    const ownsTrace = !suppliedTrace;
    try {
      const record = sessions.get(publicId);
      if (!record) {
        trace.event("session.lookup", "warning", { found: false });
        if (ownsTrace) trace.finish("success", { alreadyClosed: true });
        return false;
      }
      sessions.delete(publicId);
      trace.event("session.lookup", "success", { found: true, mock: Boolean(record.mock) });
      // 会话一关就把上传的底稿删掉。不同人访问同一个官网，底稿属于各自公司的机密，
      // 不能指望访客点「结束会话」——超时、关页面、换设备这条路径上都得清干净。
      try {
        await fileChannel.deleteFiles(publicId);
      } catch (error) {
        trace.event("session.files.cleanup", "warning", { message: error.message });
      }
      if (record.mock) {
        if (ownsTrace) trace.finish("success");
        return true;
      }
      await record.acp.close();
      try {
        await apiRequest(`/runtimes/${encodeURIComponent(record.runtimeId)}/delete`, {
          method: "POST",
          body: "{}"
        }, true, trace);
        trace.event("runtime.deleted", "success");
      } catch (error) {
        trace.event("runtime.deleted", "warning", { errorCode: error.code, message: error.message });
        // Session is already inaccessible locally. Platform-side TTL remains a fallback.
      }
      if (ownsTrace) trace.finish("success");
      return true;
    } catch (error) {
      if (ownsTrace) trace.fail(error);
      throw error;
    }
  }

  async function cleanupExpired() {
    const expired = [...sessions.values()]
      .filter(record => Date.now() - record.lastUsedAt > config.sessionTtlMs)
      .map(record => record.publicId);
    await Promise.allSettled(expired.map(closeSession));
  }

  const cleanupTimer = setInterval(() => void cleanupExpired(), 5 * 60 * 1000);
  cleanupTimer.unref?.();

  return { status, createSession, attachFiles, prompt, composeSession, closeSession, cleanupExpired, usageLedger, WorkBuddyError };
}

export { WorkBuddyError };

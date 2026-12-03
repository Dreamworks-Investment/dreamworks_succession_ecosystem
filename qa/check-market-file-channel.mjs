import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { createWealthAgentService } from "../workbuddy-agent.js";
import { createDiagnosticStore } from "../wealth-agent-diagnostics.js";
import { createMarketFileChannel } from "../market-file-channel.js";
import { handleWealthAgentApi } from "../server.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = path => readFileSync(join(root, path), "utf8");

// 静态防回归：文件通道必须从前端一路接到 Runtime prompt。
const html = read("index.html");
const client = read("js/market-agent.js");
const server = read("server.js");
const agent = read("workbuddy-agent.js");
const envExample = read(".env.example");
const builder = read("tools/build-expert-assets.mjs");

// 缓存版本只要存在且不低于引入文件通道时的版本即可——具体数字会随前端改动一直往上走，
// 写死成某个具体值会让这条断言每改一次前端就烂一次。
const clientVersion = html.match(/js\/market-agent\.js\?v=(\d+)/);
assert(clientVersion && Number(clientVersion[1]) >= 13, "market-agent.js 必须带缓存版本号，且不低于文件通道引入时的 v=13");
assert(client.includes("async function uploadAttachments"), "客户端必须实现真实附件上传");
assert(client.includes("new FormData()"), "附件上传必须使用 multipart/form-data");
assert(client.includes("form.append('sessionId'"), "上传请求必须携带会话标识");
// 2026-12 起前端拆成两条专家通道（精修 / 研究），上传必须走"会话所在的那一条"，
// 否则服务端在该专家下找不到 sessionId。两种写法都算合格。
assert(
  client.includes("fetch(`${API}/upload`") || client.includes("fetch(`${activeApiBase}/upload`"),
  "客户端必须调用市场专员上传端点（且跟随会话所在通道）"
);
assert(client.includes("await uploadAttachments()"), "发送提问前必须先上传附件");
assert(!/\[报告底稿：\$\{reports\.join/.test(client), "不得再把附件名拼进提问内容代替真实上传");
assert(server.includes('pathname === `${pathPrefix}/upload`'), "服务端必须提供上传端点");
assert(server.includes("fileChannel.saveFiles"), "上传端点必须把文件落到 workspace");
assert(server.includes("agentService.attachFiles"), "上传后必须把清单挂到会话");
assert(server.includes("fileChannel.deleteFiles"), "结束会话必须清理本地文件");
assert(agent.includes("async function attachFiles"), "WorkBuddy 服务必须支持会话附件");
assert(agent.includes("fileChannel.buildPromptEnvelope"), "真实 prompt 必须注入文件清单与内容");
// mock 时直接用纯文本，不走附件注入；withEnvelope:false 也一样（分章第二批起不重发底稿）。
assert(
  /const envelope = \(record\.mock \|\| !withEnvelope\)\s*\n\s*\? text\.trim\(\)/.test(agent),
  "演示模式（以及不重发底稿的批次）不得被文件注入污染"
);
for (const key of [
  "MARKET_AGENT_WORKSPACE_ROOT=",
  "MARKET_AGENT_MAX_UPLOAD_BYTES=",
  "WORKBUDDY_FILE_TEXT_BYTES=",
  "WORKBUDDY_FILE_BASE64_BYTES="
]) {
  assert(envExample.includes(key), `.env.example 必须说明 ${key}`);
}
assert(builder.includes("name: ${SKILL_NAME}"), "专家包构建脚本必须统一 skill 名称");
assert(builder.includes("workspace-manifest.json"), "专家包构建脚本必须产出 workspace 清单");

/* ---------------- 端到端文件通道（mock 模式，不需要真实 API Key） ---------------- */

const tempRoot = join(tmpdir(), `mgc-file-channel-qa-${randomUUID()}`);
const env = {
  WORKBUDDY_MOCK: "true",
  WORKBUDDY_MOCK_PROFILE: "market",
  MARKET_AGENT_WORKSPACE_ROOT: tempRoot
};
const diagnostics = createDiagnosticStore();
const service = createWealthAgentService({ env, diagnostics });
const channel = createMarketFileChannel({ env });
const session = await service.createSession({
  schemaVersion: "dreamworks-market-agent-v1",
  reportType: "unlisted",
  purpose: "文件通道自检"
});

function multipartField(boundary, name, value) {
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n`),
    Buffer.from(value, "utf8"),
    Buffer.from("\r\n")
  ]);
}

function multipartFile(boundary, name, filename, contentType, data) {
  return Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`),
    Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"),
    Buffer.from("\r\n")
  ]);
}

const boundary = "mgc-qa-boundary";
const reportBody = "# 测试底稿\n\n第一章：企业概况\nABCDEFG，营收 12.3 亿元。\n";
const pngBytes = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const multipart = Buffer.concat([
  multipartField(boundary, "sessionId", session.sessionId),
  multipartFile(boundary, "report", "底稿.md", "text/markdown", reportBody),
  multipartFile(boundary, "image", "封面.png", "image/png", pngBytes),
  Buffer.from(`--${boundary}--\r\n`)
]);

const request = Readable.from([multipart]);
request.method = "POST";
request.url = "/api/market-agent/upload";
request.headers = {
  host: "dreamworks.test",
  "content-type": `multipart/form-data; boundary=${boundary}`
};
const response = {
  statusCode: 0,
  headers: {},
  body: "",
  headersSent: false,
  writableEnded: false,
  destroyed: false,
  writeHead(statusCode, headers) {
    this.statusCode = statusCode;
    this.headers = headers || {};
    this.headersSent = true;
  },
  write(chunk) {
    this.body += String(chunk);
    return true;
  },
  end(chunk = "") {
    this.body += String(chunk);
    this.writableEnded = true;
  }
};

const handled = await handleWealthAgentApi(
  request,
  response,
  "/api/market-agent/upload",
  service,
  diagnostics,
  "/api/market-agent",
  channel
);
assert.equal(handled, true, "上传端点必须由市场专员 API 接管");
assert.equal(response.statusCode, 201, "合法上传应返回 201");
const payload = JSON.parse(response.body);
assert.equal(payload.ok, true);
assert.equal(payload.files.length, 2, "一次上传应包含底稿与封面图");
assert.equal(payload.files.filter(file => file.kind === "report").length, 1);
assert.equal(payload.files.filter(file => file.kind === "image").length, 1);
assert.equal(Object.hasOwn(payload.files[0], "absolutePath"), false, "浏览器不得拿到服务端绝对路径");
assert(payload.files[0].sha256 && payload.files[0].workspacePath.startsWith("inputs/"));
assert(existsSync(join(tempRoot, "sessions", session.sessionId, "manifest.json")));

const prompt = await channel.buildPromptEnvelope("请按非上市详细版转换", channel.publicManifest(await channel.readManifest(session.sessionId)));
assert(prompt.includes("【本次会话已上传文件】"), "prompt 必须包含文件清单");
assert(prompt.includes("inputs/01-底稿.md"), "prompt 必须包含 workspace 相对路径");
assert(prompt.includes("ABCDEFG，营收 12.3 亿元"), "文本底稿正文必须注入 prompt");
assert(!prompt.includes("编码：base64"), "封面图片不得注入 prompt（图片只用于封面排版，注入会撑爆大底稿的 prompt 上限）");
assert(prompt.includes("不要要求用户重新上传这些文件"), "必须明确禁止让访客重传");

/* ---------------- 底稿注入上限：235KB 的真实深度研报必须整份进来 ---------------- */

// 老上限是 160KB，按 UTF-8 算只装得下五万多个汉字；一份 235KB 的深度研报底稿
// （约 11 万字）会被砍掉三分之二，而且只在提示词末尾留一句话——访客完全看不见，
// 报告还会照常按框架写完，等于拿半份底稿交了一份像样的报告。
assert(
  channel.limits.textInjectBytes >= 1024 * 1024,
  `txt/md 注入上限默认不得低于 1MB，实际 ${channel.limits.textInjectBytes} 字节`
);

const bigDraft =
  "# 东劲新能源：确定性狠值深度报告\n\n" +
  Array.from({ length: 9000 }, (_, index) => `第${index + 1}段：储能行业景气度与主体证据的逐项对照，单位化口径下收入乘以倍数。`).join("\n\n");
const bigBytes = Buffer.byteLength(bigDraft);
assert(bigBytes > 240 * 1024, `构造的底稿要够大才有意义，实际 ${bigBytes} 字节`);
const bigSession = randomUUID();
const bigBoundary = `mgc-qa-big-${bigSession.slice(0, 8)}`;
const bigBody = Buffer.concat([
  multipartFile(bigBoundary, "files", "东劲新能源_确定性狠值深度报告.md", "text/markdown", bigDraft),
  Buffer.from(`--${bigBoundary}--\r\n`)
]);
await channel.saveFiles(
  bigSession,
  channel.parseMultipartBuffer(bigBody, bigBoundary).map(part => ({ ...part, kind: "report" }))
);
const bigPrompt = await channel.buildPromptEnvelope(
  "请按非上市详细版转换",
  channel.publicManifest(await channel.readManifest(bigSession))
);
assert(!bigPrompt.includes("超出单次注入上限"), "默认上限下 240KB 底稿不应被截断");
assert(
  bigPrompt.includes(bigDraft.trimEnd().slice(-120)),
  "底稿最后一段必须真的进到提示词里，不能只注入开头"
);
assert(Buffer.byteLength(bigPrompt) < 4 * 1024 * 1024, "注入后的提示词仍在市场专员 4MB 总上限内");

// 确实超限时：要说清截了多少、不要补写缺失章节，并且不能把汉字劈成 �。
const clippedPrompt = await channel.buildPromptEnvelope(
  "请按非上市详细版转换",
  channel.publicManifest(await channel.readManifest(bigSession)),
  { textInjectBytes: 20000 }
);
assert(clippedPrompt.includes("超出单次注入上限"), "超限时必须留下截断说明，不能静默");
assert(clippedPrompt.includes("不要推测或补写未出现的段落"), "截断说明必须禁止模型补写未见内容");
assert(!clippedPrompt.includes("\uFFFD"), "按字节截断不得把汉字劈成替换字符");

// 演示模式仍保持对话干净，不应把 base64 展示给用户。
const chunks = [];
await service.prompt(session.sessionId, "请开始", event => chunks.push(event));
const mockText = chunks.filter(event => event.type === "text").map(event => event.text).join("");
assert(!mockText.includes("base64"), "演示回复不得把 base64 暴露到对话区");
assert(mockText.includes("上市公司报告润览") || mockText.includes("非上市公司报告润览"));

await service.closeSession(session.sessionId);
assert.equal(
  existsSync(join(tempRoot, "sessions", session.sessionId)),
  false,
  "关会话必须连底稿一起删——不能指望访客点「结束会话」，超时/关页面也要清"
);

/* ---- 兜底清理：进程被强杀后留下的目录，启动时要能扫掉 ---- */
assert(typeof channel.purgeStaleSessions === "function", "文件通道要提供 purgeStaleSessions");

const staleId = "00000000-0000-4000-8000-000000000000";
mkdirSync(join(tempRoot, "sessions", staleId, "inputs"), { recursive: true });
writeFileSync(join(tempRoot, "sessions", staleId, "inputs", "旧底稿.docx"), "机密底稿");
// 把目录时间改到 3 小时前，模拟上次进程留下的残留
const staleDir = join(tempRoot, "sessions", staleId);
const past = new Date(Date.now() - 3 * 60 * 60 * 1000);
utimesSync(staleDir, past, past);
const purgedCount = await channel.purgeStaleSessions(2 * 60 * 60 * 1000);
assert(purgedCount >= 1, `超过阈值的目录要被清掉，实际删了 ${purgedCount} 个`);
assert.equal(existsSync(staleDir), false, "残留底稿目录必须删除");

// 新的目录不能误删——线上多实例共用临时目录时的保护
const freshId = "11111111-1111-4111-8111-111111111111";
mkdirSync(join(tempRoot, "sessions", freshId, "inputs"), { recursive: true });
writeFileSync(join(tempRoot, "sessions", freshId, "inputs", "在跑.docx"), "正在处理");
await channel.purgeStaleSessions(2 * 60 * 60 * 1000);
assert.equal(existsSync(join(tempRoot, "sessions", freshId)), true, "没超时的目录不能被误删");

const serverSource = readFileSync(new URL("../server.js", import.meta.url), "utf8");
assert(
  serverSource.includes("purgeStaleSessions?.(2 * 60 * 60 * 1000)"),
  "服务启动时要真的调一次兜底清理"
);
assert(
  readFileSync(new URL("../workbuddy-agent.js", import.meta.url), "utf8").includes("await fileChannel.deleteFiles(publicId)"),
  "会话关闭路径要自己删底稿，而不是只靠 server 路由"
);

rmSync(tempRoot, { recursive: true, force: true });

console.log("Market agent file channel checks passed.");

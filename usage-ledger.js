/**
 * 用量台账。
 *
 * 背景：WorkBuddy 的 agentos 没有开放用量/计费接口（/usage、/billing、/quota、
 * /credits 等一律 404），所以程序拿不到"这一份报告扣了多少积分"的官方数字。
 *
 * 退一步的办法：把自己这边能确认的事实记下来——一份报告向云端发了几次调用、
 * 每次输入多少字节、写回多少字、总共跑了多久。这些是真实测量值，换算成 token
 * 只是估算（中文约 1 字≈1 token，UTF-8 中文 3 字节/字），用来和后台账单对账足够。
 *
 * 台账写成 JSONL，一行一份报告，坏了也只坏一行，不影响出报告。
 */
import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const DEFAULT_LEDGER_PATH = join(ROOT, "data", "usage-ledger.jsonl");

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff]/g;
// UTF-8 下中文 3 字节/字，混排取一个保守折算：约 2.6 字节 ≈ 1 token。
const BYTES_PER_TOKEN = 2.6;

/** 按字符估算 token：中文 1 字≈1 token，其余约 4 字符≈1 token。 */
export function estimateTokens(text = "") {
  const source = String(text || "");
  if (!source) return 0;
  const cjk = (source.match(CJK_RE) || []).length;
  const rest = source.length - cjk;
  return Math.round(cjk + rest / 4);
}

/** 按 UTF-8 字节估算 token。只用于输入侧，因为输入是拼好的整包提示词。 */
export function estimateTokensFromBytes(bytes = 0) {
  const value = Number(bytes) || 0;
  if (value <= 0) return 0;
  return Math.round(value / BYTES_PER_TOKEN);
}

/** 把若干条台账记录汇总成一组可读数字。 */
export function summarizeUsage(entries = []) {
  const rows = Array.isArray(entries) ? entries.filter(Boolean) : [];
  const total = {
    count: rows.length,
    ok: 0,
    failed: 0,
    calls: 0,
    inputBytes: 0,
    outputChars: 0,
    inputTokens: 0,
    outputTokens: 0,
    durationMs: 0,
    realCount: 0
  };
  for (const row of rows) {
    if (row.ok === false) total.failed += 1;
    else total.ok += 1;
    if (row.tokenSource === "cloud") total.realCount += 1;
    total.calls += Number(row.calls) || 0;
    total.inputBytes += Number(row.inputBytes) || 0;
    total.outputChars += Number(row.outputChars) || 0;
    total.inputTokens += Number(row.inputTokens) || 0;
    total.outputTokens += Number(row.outputTokens) || 0;
    total.durationMs += Number(row.durationMs) || 0;
  }
  total.minutes = Math.round((total.durationMs / 60000) * 10) / 10;
  return total;
}

export function formatUsageSummary(total = {}) {
  const minutes = total.minutes ?? Math.round(((total.durationMs || 0) / 60000) * 10) / 10;
  const parts = [
    `报告 ${total.count || 0} 份（成功 ${total.ok || 0} / 失败 ${total.failed || 0}）`,
    `云端调用 ${total.calls || 0} 次`,
    `输入约 ${(total.inputTokens || 0).toLocaleString("zh-CN")} token`,
    `输出约 ${(total.outputTokens || 0).toLocaleString("zh-CN")} token`,
    `累计耗时 ${minutes} 分钟`
  ];
  if (total.realCount) parts.push(`其中 ${total.realCount} 份为云端真实用量`);
  return parts.join(" · ");
}

/**
 * 创建台账。record() 永远不抛错——出报告是主业务，记账失败不能把它带崩。
 */
export function createUsageLedger(options = {}) {
  const filePath = options.filePath || process.env.MARKET_USAGE_LEDGER || DEFAULT_LEDGER_PATH;
  let prepared = false;

  return {
    filePath,

    async record(entry = {}) {
      try {
        if (!prepared) {
          await mkdir(dirname(filePath), { recursive: true });
          prepared = true;
        }
        const row = {
          ts: new Date().toISOString(),
          kind: entry.kind || "unknown",
          mode: entry.mode || "",
          ok: entry.ok !== false,
          calls: Number(entry.calls) || 0,
          inputBytes: Number(entry.inputBytes) || 0,
          outputChars: Number(entry.outputChars) || 0,
          durationMs: Number(entry.durationMs) || 0,
          // 云端 usage_update 报过真实用量就用它（tokenSource=cloud），否则按字节/字数估算
          inputTokens: Number.isFinite(Number(entry.inputTokens))
            ? Number(entry.inputTokens)
            : estimateTokensFromBytes(entry.inputBytes),
          // 有正文就按中英混排折算；只给了字数就按「1 字≈1 token」保守计（研报正文以中文为主）
          outputTokens: Number.isFinite(Number(entry.outputTokens))
            ? Number(entry.outputTokens)
            : (entry.outputText ? estimateTokens(entry.outputText) : Math.round(Number(entry.outputChars) || 0)),
          tokenSource: entry.tokenSource === "cloud" ? "cloud" : "estimate",
          cachedReadTokens: Number(entry.cachedReadTokens) || 0,
          model: entry.model || "",
          chapters: Number(entry.chapters) || 0,
          batches: Number(entry.batches) || 0,
          traceId: entry.traceId || "",
          error: entry.error ? String(entry.error).slice(0, 200) : ""
        };
        if (entry.outputText) delete row.outputText;
        await appendFile(filePath, `${JSON.stringify(row)}\n`, "utf8");
        return row;
      } catch (error) {
        console.warn("[usage] 台账写入失败：", error && error.message ? error.message : error);
        return null;
      }
    },

    async read(limit = 500) {
      try {
        const content = await readFile(filePath, "utf8");
        const lines = content.split("\n").filter(line => line.trim());
        const slice = limit > 0 ? lines.slice(-limit) : lines;
        return slice
          .map(line => {
            try { return JSON.parse(line); } catch (error) { return null; }
          })
          .filter(Boolean);
      } catch (error) {
        if (error && error.code === "ENOENT") return [];
        throw error;
      }
    },

    async summary(limit = 500) {
      return summarizeUsage(await this.read(limit));
    }
  };
}

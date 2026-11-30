/**
 * 用量台账自检：估算口径 + 落盘 + 汇总 + 接线。
 * 官方没有计费接口，这里保证我们自己的记账是准的、且真的被调用了。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createUsageLedger,
  estimateTokens,
  estimateTokensFromBytes,
  formatUsageSummary,
  summarizeUsage
} from "../usage-ledger.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const failures = [];
function ok(label, fn) {
  try { fn(); } catch (error) { failures.push(`${label}：${error.message}`); }
}

/* ---------- ① 估算口径 ---------- */
ok("空串应为 0 token", () => assert.equal(estimateTokens(""), 0));
ok("纯中文按 1 字≈1 token", () => assert.equal(estimateTokens("估值锚点"), 4));
ok("英文按 4 字符≈1 token", () => assert.equal(estimateTokens("abcd"), 1));
ok("中英混排应介于两者之间", () => {
  const mixed = estimateTokens("估值 15.9 亿");
  assert.ok(mixed >= 4 && mixed <= 12, `混排估算异常：${mixed}`);
});
ok("按字节估算要能吃到中文 3 字节", () => {
  // 300 字节中文 ≈ 100 字 ≈ 100 token，容忍 ±20%
  const value = estimateTokensFromBytes(300);
  assert.ok(value >= 90 && value <= 130, `字节估算异常：${value}`);
});
ok("0 字节应为 0", () => assert.equal(estimateTokensFromBytes(0), 0));

/* ---------- ② 落盘与读回 ---------- */
const dir = mkdtempSync(join(tmpdir(), "mgc-usage-"));
const ledger = createUsageLedger({ filePath: join(dir, "usage-ledger.jsonl") });

await ledger.record({
  kind: "compose", mode: "C", ok: true, calls: 7,
  inputBytes: 520_000, outputChars: 33_030, durationMs: 504_000,
  outputText: "第一章 公司概况".repeat(100), chapters: 6, batches: 6, traceId: "T1"
});
await ledger.record({
  kind: "chat", mode: "D", ok: true, calls: 1,
  inputBytes: 90_000, outputChars: 8_000, durationMs: 61_000, traceId: "T2"
});
await ledger.record({ kind: "compose", mode: "C", ok: false, calls: 1, error: "OUTLINE_UNPARSABLE" });

const rows = await ledger.read();
assert.equal(rows.length, 3, "三条记录都要落盘");
assert.equal(rows[0].chapters, 6);
assert.equal(rows[2].ok, false);
assert.ok(rows[0].outputTokens > 0, "应自动按输出字数估算 token");
assert.ok(rows[0].inputTokens > 0, "应自动按输入字节估算 token");
assert.equal(rows[1].outputTokens, 8_000, "只给字数时按 1 字≈1 token 保守计，不能算成 0");
assert.ok(!("outputText" in rows[0]), "正文不该写进台账，只记长度");

const total = summarizeUsage(rows);
assert.equal(total.count, 3);
assert.equal(total.ok, 2);
assert.equal(total.failed, 1);
assert.equal(total.calls, 9);
assert.equal(total.outputChars, 41_030);
assert.equal(total.minutes, 9.4);
const text = formatUsageSummary(total);
assert.ok(text.includes("3 份") && text.includes("9 次"), `汇总文本不对：${text}`);

/* ---------- ③ 云端真实用量要优先于估算 ---------- */
const realLedger = createUsageLedger({ filePath: join(dir, "real.jsonl") });
const realRow = await realLedger.record({
  kind: "chat", mode: "B", ok: true, calls: 1,
  inputBytes: 10, outputChars: 4,
  inputTokens: 19_431, outputTokens: 3, cachedReadTokens: 0,
  tokenSource: "cloud", model: "glm-5.3-flash"
});
assert.equal(realRow.inputTokens, 19_431, "云端报了真实 token 就不能再按字节估");
assert.equal(realRow.outputTokens, 3);
assert.equal(realRow.tokenSource, "cloud");
assert.equal(realRow.model, "glm-5.3-flash", "模型名要记下来，积分单价按模型不同");
const realTotal = summarizeUsage(await realLedger.read());
assert.equal(realTotal.realCount, 1, "汇总要能数出多少份是真实用量");
assert.ok(formatUsageSummary(realTotal).includes("真实用量"), "汇总文本要标出真实用量");

/* ---------- ④ 台账读不到时不能炸 ---------- */
const empty = createUsageLedger({ filePath: join(dir, "not-yet.jsonl") });
const emptyRows = await empty.read();
assert.deepEqual(emptyRows, [], "台账还没生成时应该返回空数组，而不是抛错");

/* ---------- ⑤ 真的接到业务里了吗 ---------- */
const agentSrc = readFileSync(join(ROOT, "workbuddy-agent.js"), "utf8");
assert.ok(agentSrc.includes('from "./usage-ledger.js"'), "agent 要引入台账");
assert.ok(agentSrc.includes("usageLedger.record("), "agent 要真的写台账");
assert.ok(agentSrc.includes("ledgerWrite(record, { kind: \"chat\""), "每轮对话要记账");
assert.ok(agentSrc.includes("kind: \"compose\""), "分章生成要记账");
assert.ok(agentSrc.includes("record.usage = { calls: 0"), "一次生成要重新计数，不能串着上一单");
assert.ok(agentSrc.includes("tappedEmit"), "输出字数要在 emit 里掐，ACP 不返回正文");
assert.ok(agentSrc.includes("usageLedger,") || agentSrc.includes("usageLedger }"), "台账要能对外取用");
assert.ok(agentSrc.includes('type === "usage_update"'), "要接云端的 usage_update 才拿得到真实 token");
assert.ok(agentSrc.includes("pickAcpUsage(result?.usage)"), "runTurn 要把真实用量并入计数");
assert.ok(agentSrc.includes('usage.tokenSource = "cloud"'), "用了真实用量要打标记，便于区分估算");

// pickAcpUsage 的容错
const { pickAcpUsage } = await import("../workbuddy-agent.js");
assert.equal(pickAcpUsage(null), null, "没有 usage 时要返回 null，交给估算兜底");
assert.equal(pickAcpUsage({}), null, "usage 里没有 token 字段也要返回 null");
const picked = pickAcpUsage({ inputTokens: 19431, outputTokens: 3, cachedReadTokens: 0, model: "glm-5.3-flash" });
assert.deepEqual(
  { i: picked.inputTokens, o: picked.outputTokens, m: picked.model },
  { i: 19431, o: 3, m: "glm-5.3-flash" }
);
assert.equal(pickAcpUsage({ inputTokens: "abc" }), null, "脏数据不能被当成 0 记一笔");

if (failures.length) {
  console.error("用量台账自检未通过：");
  for (const item of failures) console.error(`  ✗ ${item}`);
  process.exit(1);
}

console.log(`PASS usage-ledger（${formatUsageSummary(total)}）`);

/**
 * 台账接线冒烟：mock 模式下真跑一遍「一轮对话 + 一次分章」，
 * 确认 record.usage 的计数被正确累加并落盘。不连云端、不花额度。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWealthAgentService } from "../workbuddy-agent.js";
import { createUsageLedger } from "../usage-ledger.js";

const dir = mkdtempSync(join(tmpdir(), "mgc-usage-wiring-"));
const ledgerPath = join(dir, "usage.jsonl");
const ledger = createUsageLedger({ filePath: ledgerPath });

const service = createWealthAgentService({
  env: {
    WORKBUDDY_MOCK: "true",
    WORKBUDDY_MOCK_PROFILE: "market",
    WORKBUDDY_API_KEY: "x".repeat(40),
    MARKET_USAGE_LEDGER: ledgerPath
  },
  usageLedger: ledger
});

const { sessionId } = await service.createSession({
  schemaVersion: "market-report/v1",
  reportType: "listed",
  reportVersion: "lite",
  reportMode: "B"
});

const emit = () => {};
await service.prompt(sessionId, "请按上市公司简版生成报告。", emit);
await service.composeSession(sessionId, { mode: "B", maxBatches: 2 }, emit);

const rows = await ledger.read();
assert.equal(rows.length, 2, "一轮对话 + 一次分章应各落一行");

const [chat, compose] = rows;
assert.equal(chat.kind, "chat");
assert.equal(chat.calls, 1, "一轮对话只调一次云端");
assert.ok(chat.outputChars > 0, "对话要能数出输出字数");
assert.ok(chat.inputTokens > 0, "对话要能估算输入 token");

assert.equal(compose.kind, "compose");
assert.equal(compose.calls, 3, "1 次探章节 + 2 批改写 = 3 次调用");
assert.equal(compose.batches, 2);
assert.ok(compose.outputChars > chat.outputChars, "分章输出字数应远大于单轮对话");
assert.ok(compose.inputBytes > 0);
assert.equal(compose.ok, true);

// 每单独立计数：分章不能把对话那一轮的字节累加进来
assert.ok(compose.calls === 1 + 2, "分章计数应从零开始");
assert.ok(compose.mode === "B");

console.log(`PASS usage-wiring（对话 ${chat.calls} 次调用 / 分章 ${compose.calls} 次调用，输出 ${compose.outputChars} 字）`);

/**
 * 查账：node tools/usage-summary.mjs [条数]
 *
 * 读 data/usage-ledger.jsonl，打印最近若干份报告的调用次数、token 估算和耗时。
 * 官方后台的「用量/积分」是权威数字；这里的作用是对账——
 * 你看到后台涨了多少积分，能对上「这周生成了几份报告、每份调了几次云端」。
 */
import { fileURLToPath } from "node:url";

import { createUsageLedger, formatUsageSummary, summarizeUsage } from "../usage-ledger.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const limit = Number(process.argv[2]) || 20;
const ledger = createUsageLedger({ filePath: process.env.MARKET_USAGE_LEDGER || undefined });

const rows = await ledger.read(limit);
if (!rows.length) {
  console.log(`台账还是空的：${ledger.filePath}`);
  console.log("生成第一份报告后，这里会出现一行记录。");
  process.exit(0);
}

const pad = (value, width) => String(value).padStart(width);
const KIND = { compose: "分章", chat: "对话" };

console.log(`台账：${ledger.filePath}`);
console.log("");
console.log("时间                 类型  模式  调用  输入token  输出token   耗时   来源  结果");
console.log("-".repeat(86));
for (const row of rows) {
  const time = new Date(row.ts).toLocaleString("zh-CN", { hour12: false });
  const minutes = Math.round(((row.durationMs || 0) / 60000) * 10) / 10;
  console.log(
    [
      time.padEnd(19),
      (KIND[row.kind] || row.kind || "?").padEnd(4),
      pad(row.mode || "-", 4),
      pad(row.calls || 0, 4),
      pad((row.inputTokens || 0).toLocaleString("zh-CN"), 10),
      pad((row.outputTokens || 0).toLocaleString("zh-CN"), 10),
      pad(`${minutes}分`, 6),
      pad(row.tokenSource === "cloud" ? "真实" : "估算", 4),
      row.ok === false ? `失败 ${row.error || ""}`.trim() : "成功"
    ].join(" ")
  );
}
console.log("-".repeat(86));
console.log(`合计（最近 ${rows.length} 条）：${formatUsageSummary(summarizeUsage(rows))}`);
console.log("");
console.log("说明：「真实」= 云端 usage_update 直接返回的 token；");
console.log("      「估算」= 按发出字节 / 写回字数折算，误差约 ±20%；");
console.log("      积分金额以 WorkBuddy 后台的用量页为准（官方未开放计费接口）。");

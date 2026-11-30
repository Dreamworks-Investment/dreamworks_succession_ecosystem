/**
 * 报告预览渲染自检。
 * 用 vm 在 Node 里跑浏览器脚本（它不碰 DOM），验证：
 * - 标题层级认得出「第X章 / 一、/（一）」
 * - 表格能还原成 table，列数对齐，不会把分隔行当成数据
 * - 加粗能还原，且 <script> 必须被转义（预览是用 innerHTML 塞进去的）
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

let failures = 0;
function assert(condition, message) {
  if (condition) console.log("  ✓ " + message);
  else { console.log("  ✗ " + message); failures += 1; }
}

const source = readFileSync(resolve(ROOT, "js/report-preview.js"), "utf8");
const sandbox = { module: { exports: {} } };
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "report-preview.js" });
const preview = sandbox.MGCReportPreview || (sandbox.module && sandbox.module.exports);
assert(Boolean(preview && typeof preview.toHTML === "function"), "预览模块要挂出来，并且有 toHTML");

const sample = `## 第一章 公司与赛道概览

圣得西是区域性男装企业，**2025 年营收 15.9 亿元**。

| 指标 | 2023 | 2024 | 2025 |
| --- | --- | --- | --- |
| 营业收入（亿元） | 13.2 | 14.5 | 15.9 |
| 净利率 | 6.1% | 7.0% | 7.4% |

### 一、收入结构

- 直营渠道占比 62%
- 加盟渠道占比 38%

（一）线上贡献

线上占比不足 8%，**暂无法测算**单独估值。`;

const html = preview.toHTML(sample);

assert(html.includes("<h2") && html.includes("第一章 公司与赛道概览"), "二级标题要渲染成标题，而不是段落");
assert(html.includes("<h3"), "「一、」要渲染成三级标题");
assert(html.includes("<h4"), "「（一）」要渲染成四级标题");
assert(html.includes("<table") && html.includes("<th>指标</th>"), "表格要真的渲染成 table");
assert(!html.includes("| --- |"), "分隔行不能漏成正文");
assert((html.match(/<tr>/g) || []).length === 3, `表头 + 两行数据 = 3 行，当前 ${(html.match(/<tr>/g) || []).length}`);
assert(html.includes("<td>15.9</td>"), "单元格内容要落在 td 里");
assert(html.includes("<strong>2025 年营收 15.9 亿元</strong>"), "加粗要还原");
assert(html.includes("<ul") && html.includes("<li>直营渠道占比 62%</li>"), "列表要渲染成 ul/li");

const evil = preview.toHTML('正常文字 <script>alert(1)</script> 与 <img src=x onerror=1>');
assert(!evil.includes("<script>"), "脚本标签必须被转义，否则预览面板等于开了个 XSS 口子");
assert(!evil.includes("onerror=1>"), "带事件的标签也要转义掉");

const blocks = preview.parseBlocks(sample);
assert(blocks.filter(b => b.type === "table").length === 1, "只认出一个表格");
assert(preview.countTables(sample) === 1, "表格计数要准");
assert(preview.chapterCount(sample) >= 1, "章节计数要能数到第一章");
assert(preview.countChars("你好\n\n 世界 ") === 4, "字数统计要忽略空白");

assert(preview.toHTML("").trim() === "", "空正文不能渲染出占位垃圾");

if (failures) {
  console.error(`预览渲染自检未通过：${failures} 项`);
  process.exit(1);
}
console.log("PASS report-preview（标题/表格/加粗还原，XSS 已转义）");

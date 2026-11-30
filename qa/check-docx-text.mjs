/**
 * docx 正文提取自检。跑法：node qa/check-docx-text.mjs
 *
 * 两条路径都要覆盖：
 * ① 我们自己生成的 docx（store 压缩）——验证 roundtrip；
 * ② 真实研报底稿（deflate 压缩，4.5MB）——验证压得动、提得净。
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractDocxText, readZipEntries, documentXmlToMarkdown } from "../docx-text.js";
import { renderReportDocx } from "../report-render.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];
function assert(condition, message) {
  if (!condition) failures.push(message);
}

/* ---------------- 路径①：自己生成的 docx 能原样读回来 ---------------- */

const markdown = [
  "# 第一章：公司与赛道概览",
  "",
  "本公司主营男装西服套装与团体定制。",
  "",
  "## 一、要点",
  "",
  "| 项目 | 本期 | 说明 |",
  "| --- | --- | --- |",
  "| 营业收入 | 待核 | 缺原始凭证 |",
  "| 毛利率 | 暂无法测算 | 待补成本明细 |",
  "",
  "# 第二章：商业模式与收入结构",
  "",
  "收入由批发、直营与团体定制三块构成。"
].join("\n");

const docx = renderReportDocx({ markdown, company: "测试公司", versionLabel: "详版" });
assert(Buffer.isBuffer(docx) && docx.length > 5000, "renderReportDocx 应产出非空 docx");

const entries = readZipEntries(docx);
assert(entries.has("word/document.xml"), "zip 读取应能找到 word/document.xml");
assert(entries.has("[Content_Types].xml"), "zip 读取应能找到 [Content_Types].xml");

const roundtrip = extractDocxText(docx, { maxBytes: 500000 });
assert(roundtrip.text.includes("男装西服套装"), "读回的正文应包含原文内容");
assert(roundtrip.text.includes("公司与赛道概览"), "读回的正文应保留章标题");
assert(roundtrip.text.includes("营业收入"), "读回的正文应保留表格内容");
assert(!roundtrip.text.includes("<w:"), "读回的正文不能残留 XML 标签");

/* ---------------- 路径②：真实研报底稿 ---------------- */

const realPath = path.join(ROOT, "test-fixtures", "draft-sample.docx");
const fallbackPath = "E:/Workbuddy/2026-11-27-15-01-49/output/圣得西_确定性狠值深度报告（简版）.docx";
const target = existsSync(realPath) ? realPath : (existsSync(fallbackPath) ? fallbackPath : "");

if (!target) {
  console.log("⚠ 跳过真实底稿校验：找不到 test-fixtures/draft-sample.docx 或本地样例");
} else {
  const buffer = readFileSync(target);
  const started = Date.now();
  const result = extractDocxText(buffer, { maxBytes: 1200 * 1024 });
  const elapsed = Date.now() - started;

  assert(result.text.length > 5000, `真实底稿应提出足量正文（当前 ${result.text.length} 字）`);
  assert(result.bytes < 1200 * 1024, `真实底稿提纯后应能内联（当前 ${(result.bytes / 1024).toFixed(0)}KB）`);
  assert(result.bytes * 20 < buffer.length, "提纯后体积应远小于原文件，否则等于没提");
  assert((result.text.match(/^# 第[一二三四五六七八九十百\d]+[章节]/gm) || []).length >= 5, "应识别出多个章标题");
  assert((result.text.match(/^\| --- /gm) || []).length >= 5, "应识别出多张表格");
  assert(!result.text.includes("<w:"), "不能残留 XML 标签");
  assert(!/&(?:amp|lt|gt|quot|apos|#\d+);/.test(result.text), "不能残留未解码的 XML 实体");
  assert(elapsed < 3000, `提取应在 3 秒内完成（实际 ${elapsed}ms）`);

  // 表格列数一致性：每条表格线之后的行，管道数应与表头相同
  const lines = result.text.split("\n");
  let mismatched = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (!/^\| --- /.test(lines[index])) continue;
    const expected = (lines[index].match(/\|/g) || []).length;
    let cursor = index - 1;
    while (cursor >= 0 && lines[cursor].startsWith("|")) {
      if ((lines[cursor].match(/\|/g) || []).length !== expected) mismatched += 1;
      cursor -= 1;
    }
  }
  assert(mismatched === 0, `表格列数应一致，发现 ${mismatched} 行列数不匹配`);

  console.log(`真实底稿：${(buffer.length / 1024 / 1024).toFixed(2)}MB → ${(result.bytes / 1024).toFixed(0)}KB，${elapsed}ms`);
}

/* ---------------- 边界：非 zip / 空 XML ---------------- */

try {
  extractDocxText(Buffer.from("这不是一个 docx"));
  failures.push("非 zip 输入应当抛错，而不是返回空正文");
} catch (error) {
  assert(/zip|docx/i.test(error.message), `非 zip 输入的报错要有意义（当前：${error.message}）`);
}

assert(documentXmlToMarkdown("<w:body><w:p><w:r><w:t>只有一段</w:t></w:r></w:p></w:body>") === "只有一段", "单段落应正常提取");

if (failures.length) {
  console.error("docx 提取自检未通过：");
  for (const item of failures) console.error(`  ✗ ${item}`);
  process.exit(1);
}

console.log("PASS docx-text（roundtrip + 真实底稿提纯 + 表格列数一致）");

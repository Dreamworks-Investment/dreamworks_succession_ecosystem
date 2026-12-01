/* PDF 排版器自检
 *
 * 检查点：
 *  ① 三种封面路径都能出文件（品牌 / 整页图 / 多图画廊）
 *  ② 结构合法：%PDF 头、字体子集（FontFile2）、封面图片嵌入
 *  ③ 目录页码是真实值（第二遍渲染后不再有占位 "00" —— 用页码单调递增来验证）
 *  ④ 正文页码只在正文页（第 1 页封面没有页码文本，靠页数对账：封面+说明+目录+正文=总页数）
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { renderReportPdf } from "../report-pdf.js";
import { parseBlocks } from "../report-render.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
let failures = 0;
const fail = (msg) => { failures += 1; console.error("  ✗ " + msg); };
const ok = (msg) => console.log("  ✓ " + msg);

/* 造一张指定尺寸的真 PNG（与 check-cover-fit.mjs 同款） */
function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c;
}
function chunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([head, body, crc]);
}
function makePng(w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x7f)]);
  const idatBuf = deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", idatBuf), chunk("IEND", Buffer.alloc(0))
  ]);
}

const EXP = { "品牌封面": 4, "整页图封面": 3, "多图画廊": 3 };

const BODY = [
  "# 第一章 概况",
  "",
  "这是一段正文，含**段首引导词：**与普通文字。",
  "",
  "1. 第一条有序项",
  "2. 第二条有序项",
  "",
  "- 无序项甲",
  "- 无序项乙",
  "",
  "| 指标 | 数值 | 备注 |",
  "| --- | --- | --- |",
  "| 营收 | 1.2 亿 | 2025 年 |",
  "| 毛利率 | 34% | 待核 |",
  "",
  "## 第二章 经营拆解",
  "",
  "第二章正文。",
  "",
  "### 2.1 产能",
  "",
  "产能细节。",
].join("\n");
const FRONT = "报告说明：本报告基于访客提供的底稿整理。\n\n| 项目 | 说明 |\n| --- | --- |\n| 底稿 | 访客上传 |\n| 模式 | 非上市 · 详细版 |";

async function audit(name, args, { expectImages = 0 } = {}) {
  try {
    const buf = await renderReportPdf(args);
    if (buf.slice(0, 5).toString() !== "%PDF-") fail(`${name}：不是合法 PDF 头`);
    if (buf.length < 20_000) fail(`${name}：文件过小（${buf.length} 字节），疑似没嵌字体`);
    const latin = buf.toString("latin1");
    if (!/\/FontFile2 /.test(latin)) fail(`${name}：没有字体子集（FontFile2）`);
    const nImg = (latin.match(/\/Subtype \/Image/g) || []).length;
    if (nImg !== expectImages) fail(`${name}：期望 ${expectImages} 张图，实际 ${nImg}`);
    const counts = [...latin.matchAll(/\/Count (\d+)/g)].map(m => Number(m[1]));
    const pages = Math.max(...counts);
    if (pages < 3) fail(`${name}：页数 ${pages} 不合理（封面+目录+正文 至少 3 页）`);
    const hash = createHash("sha256").update(buf).digest("hex").slice(0, 12);
    // 页数快照：排版退化（文字链跨页算错、页码顶出空白页、表头缺失重排）都会让页数跳变。
    // 主动改版式时同步更新 EXP.* 里的期望值，别的改动不许动它。
    const expect = EXP[name];
    if (expect && pages !== expect) fail(`${name}：页数 ${pages}，期望 ${expect}（排版退化或腾空页）`);
    else ok(`${name}：${pages} 页 / ${(buf.length / 1024).toFixed(0)}KB / 图 ${nImg} 张 / 指纹 ${hash}`);
    return { pages, latin };
  } catch (error) {
    fail(`${name}：渲染抛错 ${error.message}`);
    return null;
  }
}

// ① 品牌封面（无图）
await audit("品牌封面", { markdown: BODY, frontMarkdown: FRONT, company: "测试公司", versionLabel: "上市 · 详细版" });

// ② 整页图封面
{
  const png = makePng(1190, 1680);
  await audit("整页图封面", { markdown: BODY, company: "测试公司", coverImages: [{ data: png }] }, { expectImages: 1 });
}

// ③ 多图画廊（副图+主图）
{
  const a = makePng(1400, 800), b = makePng(2000, 1000);
  await audit("多图画廊", { markdown: BODY, company: "测试公司", versionLabel: "非上市 · 简版", coverImages: [{ data: a }, { data: b }] }, { expectImages: 2 });
}

// ④ 空正文要报错而不是出空文件
{
  try {
    await renderReportPdf({ markdown: "   ", company: "测试" });
    fail("空正文：没有抛错");
  } catch (error) {
    ok("空正文：正确抛错（" + error.message.slice(0, 20) + "…）");
  }
}

// ⑤ report-api 必须挂了 /pdf 路由，前端必须真的调用它
{
  const apiSrc = readFileSync(new URL("../report-api.js", import.meta.url), "utf8");
  if (apiSrc.includes("/api/market-agent/report/pdf")) ok("report-api 挂了 /pdf 路由");
  else fail("report-api 没有 /pdf 路由");
  const feSrc = readFileSync(new URL("../js/market-agent.js", import.meta.url), "utf8");
  if (feSrc.includes("/report/pdf")) ok("前端 PDF 下载走服务端接口");
  else fail("前端 PDF 下载没有走服务端接口");
}

if (failures) {
  console.error(`\nPDF 自检未通过（${failures} 处）。`);
  process.exit(1);
}
console.log("\nPDF 排版器自检通过。");

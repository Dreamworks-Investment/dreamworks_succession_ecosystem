/* 封面整页高度回归检查
 *
 * 背景：封面表格的内文若超过一页（16838 twips），Word 会把溢出的段落挪到第 2 页，
 * 而封面表格整行都是深蓝底色——于是封面后面多出一整页几乎空白的深蓝页。
 * 曾因两个隐患触发过：
 *   ① 图片段落继承正文 1.35 倍行距，图片行高被放大 1.35 倍；
 *   ② 分节符空段落用 Normal 默认行高（约 444 twips），跟在满页封面表格后必然溢出。
 * 本检查把三种封面（品牌 / 整页图 / 多图画廊）各自生成的封面表格逐段求和，
 * 断言：内容 ≤ COVER_H，且 封面表格高 + 分节符段落高 ≤ 页高。
 */
import { renderReportDocx } from "../report-render.js";
import { deflateSync } from "node:zlib";

const PAGE_H = 16838;
const COVER_H = 16800;
let failures = 0;
const fail = (msg) => { failures += 1; console.error("  ✗ " + msg); };
const ok = (msg) => console.log("  ✓ " + msg);

/* 造一张指定尺寸的真 PNG（1×w 像素逐行，RGB），report-render 的 imageInfo 认头部即可 */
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
  ihdr[8] = 8; ihdr[9] = 2; // 8bit RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3, 0x7f)]);
  const idat = deflateSync(Buffer.concat(Array.from({ length: h }, () => row)));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))
  ]);
}

/* 从 document.xml 里取第一个表格（封面）并逐段累加 exact/auto 行高 */
function coverAudit(xml) {
  const start = xml.indexOf("<w:tbl>");
  const end = xml.indexOf("</w:tbl>") + 8;
  const tbl = xml.slice(start, end);
  const trHeight = Number(/<w:trHeight w:val="(\d+)"/.exec(tbl)?.[1] || 0);
  const paras = tbl.match(/<w:p>[\s\S]*?<\/w:p>/g) || [];
  let total = 0;
  for (const p of paras) {
    const s = /<w:spacing[^/]*\/>/.exec(p)?.[0] || "";
    const before = Number(/w:before="(-?\d+)"/.exec(s)?.[1] || 0);
    const line = Number(/w:line="(\d+)"/.exec(s)?.[1] || 0);
    const rule = /w:lineRule="(\w+)"/.exec(s)?.[1] || "auto";
    const ext = /<wp:extent cx="\d+" cy="(\d+)"/.exec(p);
    const imgH = ext ? Math.round(Number(ext[1]) / 635) : 0;
    // exact 行距：段落高 = before + line（图片必须装得下，line ≥ 图片高）
    // auto 行距（图片段落）：段落高 ≈ before + 图片高 + 段落标记下沉（sz2 约 2 twips）
    if (rule === "exact" && line) total += before + line;
    else if (imgH) total += before + imgH + 2;
    else total += before + (line || 324);
  }
  // 表格后的分节符段落
  const after = xml.slice(end, end + 600);
  const sectPara = /<w:p><w:pPr><w:spacing[^/]*w:line="(\d+)"[^/]*w:lineRule="exact"[\s\S]*?<\/w:p>/.exec(after);
  const sectH = sectPara ? Number(sectPara[1]) : 444;
  return { trHeight, total, sectH };
}

function audit(name, xml, { expectImages = null, label: labelIn } = {}) {
  const label = labelIn || (expectImages == null ? "品牌封面" : expectImages === 1 ? "整页图封面" : "多图画廊封面");
  const hasCoverTable = xml.indexOf("<w:tbl>") < xml.indexOf("<pic:pic ");
  if (expectImages === 1 && !hasCoverTable) {
    // 整页图封面：没有封面表格，正文前只有一张满页图 + 分节符段落
    const firstImg = /<wp:extent cx="\d+" cy="(\d+)"/.exec(xml);
    const imgH = firstImg ? Math.round(Number(firstImg[1]) / 635) : 0;
    const sectH = Number(/<w:p><w:pPr><w:spacing[^/]*w:line="(\d+)"[^/]*w:lineRule="exact"/.exec(xml)?.[1] || 444);
    if (imgH > COVER_H) fail(`${label}：整页图 ${imgH} > COVER_H ${COVER_H}`);
    else if (imgH + 2 + sectH > PAGE_H) fail(`${label}：整页图 ${imgH} + 分节符 ${sectH} > 页高 ${PAGE_H}`);
    else ok(`${label}：整页图 ${imgH} + 分节符 ${sectH} = ${imgH + 2 + sectH} ≤ ${PAGE_H}`);
    return;
  }
  const a = coverAudit(xml);
  if (a.total > COVER_H) fail(`${label}：内容 ${a.total} > COVER_H ${COVER_H}，会溢出到第 2 页`);
  else if (a.trHeight + a.sectH > PAGE_H) fail(`${label}：表格 ${a.trHeight} + 分节符 ${a.sectH} > 页高 ${PAGE_H}`);
  else ok(`${label}：内容 ${a.total} ≤ ${COVER_H}，表格+分节符 ${a.trHeight + a.sectH} ≤ ${PAGE_H}`);
  if (expectImages != null) {
    const n = (xml.slice(xml.indexOf("<w:tbl>"), xml.indexOf("</w:tbl>")).match(/<pic:pic /g) || []).length;
    if (n !== expectImages) fail(`${label}：期望 ${expectImages} 张图，实际 ${n}`);
    else ok(`${label}：图片数 ${n} 正确`);
  }
}

const BODY = "# 一级标题\n\n正文段落。\n\n| 列一 | 列二 |\n| --- | --- |\n| 甲 | 乙 |\n";
const FRONT = "报告说明正文。\n";

// ① 品牌封面（无图）
{
  const xml = renderReportDocx({ markdown: BODY, frontMarkdown: FRONT, company: "测试公司", versionLabel: "上市 · 详细版" }).toString("latin1");
  audit("brand", xml, { expectImages: 0, label: "品牌封面" });
}

// ② 整页图封面（单张 A4 比例图）
{
  const png = makePng(1190, 1680); // 比例 0.708 ≈ A4
  const xml = renderReportDocx({ markdown: BODY, company: "测试公司", coverImages: [{ data: png, name: "a.png" }] }).toString("latin1");
  audit("preset", xml, { expectImages: 1 });
}

// ③ 多图画廊：复刻东劲实测尺寸（副图 3766×2200 + 主图 9666×4697，当时就是这组把封面顶出去的）
{
  const a = makePng(3766, 2200);
  const b = makePng(9666, 4697);
  const xml = renderReportDocx({ markdown: BODY, company: "深圳东劲新能源科技有限公司", versionLabel: "非上市 · 详细版", coverImages: [{ data: a, name: "1.png" }, { data: b, name: "2.png" }] }).toString("latin1");
  audit("gallery-dongjin", xml, { expectImages: 2 });
}

// ④ 极端竖图：3 张高图，考验主图上限收缩
{
  const imgs = [makePng(1000, 4000), makePng(1000, 4000), makePng(1000, 4000)];
  const xml = renderReportDocx({ markdown: BODY, company: "竖图压力测试公司名称很长很长", versionLabel: "上市 · 简版", coverImages: imgs.map((data, i) => ({ data, name: `${i}.png` })) }).toString("latin1");
  audit("gallery-portrait", xml, { expectImages: 3 });
}

if (failures) {
  console.error(`\n封面高度自检未通过（${failures} 处）。`);
  process.exit(1);
}
console.log("\n封面整页高度自检通过。");

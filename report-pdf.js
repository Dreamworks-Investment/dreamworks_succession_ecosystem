/* 梦工场市场专员 · 服务端 PDF 排版器
 *
 * 为什么需要它：下载栏四个格式里 .md/.html 在浏览器端就能出，.docx 走服务端完整排版，
 * 但 .pdf 之前只是打开打印窗口让访客手动「另存为 PDF」——不算真正的下载。
 * 火山引擎环境没有 Word、没有 Chromium，所以用纯 JS 的 pdfkit 做服务端排版，
 * vendored 在 vendor/（零 npm install，部署方式不变）。
 *
 * 字体：思源黑体 Noto Sans SC 可变字体（OFL 开源授权，可随发布包分发），
 * 子集嵌入（只嵌用到的字形），单份 PDF 体积可控。加粗用描边（fill+stroke）实现——
 * 可变字体没有独立的 Bold 实例，描边是跨平台最稳的做法。
 *
 * 版式与 report-render.js（docx）同一套语言：
 *   A4 / 上下 62pt、左右 68pt / 正文 11pt / 行距 1.35
 *   封面（品牌深蓝金 / 整页图 / 多图画廊）→ 报告说明 → 目录（真实页码）→ 正文（页码从 1 起）
 *   表格：深蓝表头白字、表头下金线、隔行 F5F8FB、外框深蓝、跨页重复表头
 *
 * 目录页码：docx 用 TOC 域靠 Word 打开时刷新；PDF 是最终形态，所以跑两遍——
 * 第一遍渲染时同步记录每个标题落在正文第几页，第二遍把真实页码写进目录。
 * 两遍的目录行数一致，分页因此稳定一致。
 */
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { parseBlocks } from "./report-render.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const PDFDocument = require(join(HERE, "vendor/node_modules/pdfkit/js/pdfkit.js"));

const FONT_PATH = join(HERE, "fonts/NotoSansSC-VF.ttf");

/* 品牌色：与 report-render.js 完全一致 */
const NAVY = "#0D2B48";
const NAVY_DEEP = "#071C33";
const NAVY_SOFT = "#16395E";
const GOLD = "#C8A02A";
const GOLD_LIGHT = "#E1B92F";
const INK = "#1A1A1A";
const MUTED = "#595959";
const COVER_INK = "#F4F7FB";
const COVER_MUTED = "#AEBED0";
const BAND = "#F5F8FB";

const PAGE_W = 595.28, PAGE_H = 841.89;
const MARGIN = { top: 62, bottom: 62, left: 68, right: 68 };
const CONTENT_W = PAGE_W - MARGIN.left - MARGIN.right;   // 459.28pt
const CONTENT_BOTTOM = PAGE_H - MARGIN.bottom;

const BODY_SIZE = 11;
const INDENT = "\u3000\u3000"; // 首行缩进两字符
const TOC_PER_PAGE = 24;

const BOLD_RE = /\*\*(.+?)\*\*/g;

/* 行内加粗切分，语义与 report-render.js 的 runs() 一致：
 * mode=lead 只保留「段首且以冒号结尾/独占整段」的加粗（段首引导词）；
 * mode=none 用于表格数据行与标题（加粗只留表头与段首引导词）。 */
function segments(text, mode = "lead") {
  const out = [];
  let pos = 0;
  let m;
  const src = String(text || "");
  BOLD_RE.lastIndex = 0;
  while ((m = BOLD_RE.exec(src)) !== null) {
    let keep = true;
    if (mode === "none") keep = false;
    else if (mode === "lead") {
      const tail = m[1].replace(/\s+$/, "");
      keep = m.index === 0 && (m.index + m[0].length >= src.length || /[：:]$/.test(tail));
    }
    if (m.index > pos) out.push({ t: src.slice(pos, m.index), bold: false });
    if (m[1]) out.push({ t: m[1], bold: keep });
    pos = m.index + m[0].length;
  }
  if (pos < src.length) out.push({ t: src.slice(pos), bold: false });
  if (!out.length) out.push({ t: src, bold: false });
  return out;
}

function fitPt(doc, text, size, maxW) {
  doc.fontSize(size);
  const w = doc.widthOfString(text);
  return w > maxW ? Math.max(14, Math.floor((size * maxW) / w)) : size;
}

/* ───────────── 封面（与 docx 的三个封面路径一一对应） ───────────── */
function centeredLine(doc, str, pt, color, y, { sp = 0, bold = false } = {}) {
  doc.fontSize(pt).fillColor(color);
  if (bold) doc.lineWidth(0.6).strokeColor(color);
  doc.text(str, 0, y, { width: PAGE_W, align: "center", characterSpacing: sp, lineBreak: false, stroke: bold });
}

function goldRule(doc, y, halfW = 148) {
  doc.moveTo(PAGE_W / 2 - halfW, y).lineTo(PAGE_W / 2 + halfW, y).lineWidth(1).stroke(GOLD);
}

function drawBrandCover(doc, { company, series, versionLabel }) {
  doc.rect(0, 0, PAGE_W, PAGE_H).fill(NAVY_DEEP);
  const name = company || "研究报告";

  centeredLine(doc, `深度研究报告  ·  ${series || "经典狠值系列"}`, 10.5, GOLD, 190, { sp: 3.8 });
  goldRule(doc, 224);
  const tpt = fitPt(doc, name, 30, 430);
  centeredLine(doc, name, tpt, COVER_INK, 246, { sp: 1.4, bold: true });
  centeredLine(doc, "“确定性狠值” 深度研究报告", 16, GOLD_LIGHT, 246 + tpt * 1.35 + 12, { sp: 1.0, bold: true });

  let y = 246 + tpt * 1.35 + 12 + 26 + 26;
  if (versionLabel) { centeredLine(doc, versionLabel, 11, COVER_MUTED, y, { sp: 2.4 }); y += 30; }
  y += 92;
  for (const [k, v] of [["研究对象", name], ["报告系列", series || "经典狠值系列"], ...(versionLabel ? [["版本", versionLabel]] : [])]) {
    doc.fontSize(10.5);
    const keyW = doc.widthOfString(k);
    const valW = doc.widthOfString("　　" + v);
    doc.fillColor(GOLD).text(k, (PAGE_W - keyW - 22 - valW) / 2, y, { characterSpacing: 1.2, lineBreak: false });
    doc.fillColor(COVER_MUTED).text("　　" + v, (PAGE_W - keyW - 22 - valW) / 2 + keyW + 22, y, { align: "left", lineBreak: false });
    y += 20;
  }
  centeredLine(doc, "研究主体：梦工场投资研究组　·　2026 年 11 月", 10, COVER_MUTED, 782, { sp: 1.4 });
  goldRule(doc, 802);
  centeredLine(doc, [series || "经典狠值系列", versionLabel].filter(Boolean).join("  ·  "), 9.5, GOLD, 814, { sp: 2.0 });
  doc.fillColor(INK);
}

function drawGalleryCover(doc, { images, company, series, versionLabel }) {
  doc.rect(0, 0, PAGE_W, PAGE_H).fill(NAVY_DEEP);
  const name = company || "研究报告";
  const innerW = 483;                      // 9666 twips
  const GAP = 12;

  let y = 20;
  centeredLine(doc, `深度研究报告  ·  ${series || "经典狠值系列"}`, 10.5, GOLD, y, { sp: 3.8 });
  y += 28;
  goldRule(doc, y, 134);
  y += 21;
  const tpt = fitPt(doc, name, 26, 420);
  centeredLine(doc, name, tpt, COVER_INK, y, { sp: 1.2, bold: true });
  y += tpt * 1.3 + 9;
  centeredLine(doc, "“确定性狠值” 深度研究报告", 15, GOLD_LIGHT, y, { sp: 1.0, bold: true });
  y += 29;
  if (versionLabel) { centeredLine(doc, versionLabel, 10.5, COVER_MUTED, y, { sp: 2.4 }); y += 25; }

  const fit = (img, maxW, maxH) => {
    const r = img.width / img.height;
    let w = maxW, h = w / r;
    if (h > maxH) { h = maxH; w = h * r; }
    return { w, h };
  };
  const others = images.slice(0, -1);
  const main = images[images.length - 1];
  let topRow = null;
  if (others.length === 1) topRow = [{ src: others[0], ...fit(others[0], innerW * 0.62, 110) }];
  else if (others.length >= 2) {
    const each = (innerW - GAP) / 2;
    const h = Math.min(130, ...others.slice(0, 2).map(i => each / (i.width / i.height)));
    topRow = others.slice(0, 2).map(i => ({ src: i, ...fit(i, each, h) }));
  }
  const mainFit = fit(main, innerW, 310);
  const footH = 15 + 28 + 22 + 13;
  const usedH = y + (topRow ? topRow[0].h + GAP : 0) + mainFit.h + footH;
  const preGap = Math.max(26, Math.round(26 + (PAGE_H - usedH) * 0.32));

  if (topRow) {
    y += preGap;
    const totalW = topRow.reduce((a, i) => a + i.w, 0) + GAP * (topRow.length - 1);
    let x = (PAGE_W - totalW) / 2;
    for (const i of topRow) {
      doc.image(i.src, x, y, { width: i.w, height: i.h });
      x += i.w + GAP;
    }
    y += topRow[0].h + GAP;
  } else {
    y += preGap;
  }
  doc.image(main, (PAGE_W - mainFit.w) / 2, y, { width: mainFit.w, height: mainFit.h });

  centeredLine(doc, "研究主体：梦工场投资研究组　·　2026 年 11 月", 10, COVER_MUTED, 782, { sp: 1.4 });
  goldRule(doc, 802, 134);
  centeredLine(doc, [series || "经典狠值系列", versionLabel].filter(Boolean).join("  ·  "), 9.5, GOLD, 814, { sp: 2.0 });
  doc.fillColor(INK);
}

/* ───────────── 正文部件 ───────────── */
function drawRuns(doc, segs, { size = BODY_SIZE, color = INK, opts = {} } = {}) {
  doc.fontSize(size).fillColor(color);
  segs.forEach((seg, i) => {
    const o = { ...opts, continued: i < segs.length - 1, stroke: seg.bold };
    if (seg.bold) doc.lineWidth(Math.max(0.35, size * 0.045)).strokeColor(color);
    doc.text(seg.t, o);
  });
  doc.x = MARGIN.left;
}

function renderParagraph(doc, text, { size = BODY_SIZE, color = INK, indent = true, mode = "lead", gapAfter = 6 } = {}) {
  const segs = segments(text, mode);
  if (indent && segs.length) segs[0] = { ...segs[0], t: INDENT + segs[0].t };
  drawRuns(doc, segs, { size, color, opts: { lineGap: 3.5, paragraphGap: gapAfter, width: CONTENT_W } });
}

function drawHeading(doc, block) {
  const conf = { 1: [16, NAVY, 22], 2: [13, NAVY_DEEP, 15], 3: [11.5, NAVY_SOFT, 9] }[Math.min(block.level, 3)];
  const [size, color, before] = conf;
  // keepNext：标题至少与后文两行同页，放不下就推到新页
  if (doc.y + size * 1.6 + 36 > CONTENT_BOTTOM) doc.addPage();
  else doc.y += Math.max(6, before * 0.6);
  drawRuns(doc, segments(block.text, "none"), { size, color, opts: { lineBreak: false, width: CONTENT_W, lineGap: 2 } });
  if (block.level === 1) {
    doc.moveTo(MARGIN.left, doc.y + 7).lineTo(MARGIN.left + CONTENT_W, doc.y + 7).lineWidth(1).stroke(GOLD);
    doc.y += 16;
  } else {
    doc.y += 9;
  }
  doc.x = MARGIN.left;
}

function tableWidths(doc, rows) {
  const ncol = Math.max(...rows.map(r => r.length));
  const drawW = (s) => [...String(s || "")].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e80 ? 2 : 1), 0);
  const cellPt = 9.5;
  doc.fontSize(cellPt);
  const ideal = [];
  for (let c = 0; c < ncol; c++) {
    const hdr = rows[0]?.[c] || "";
    let data = 0;
    for (let r = 1; r < rows.length; r++) data = Math.max(data, drawW(rows[r][c]));
    const hW = drawW(hdr) * cellPt * 0.52;
    const dW = Math.min(data, 34) * cellPt * 0.52 * 0.9;
    ideal.push(Math.max(hW, dW, 30) + 8);
  }
  const sum = ideal.reduce((a, b) => a + b, 0);
  const widths = sum > CONTENT_W ? ideal.map(w => (w * CONTENT_W) / sum) : ideal;
  const floor = 34;
  const deficit = widths.reduce((a, w) => a + (w < floor ? floor - w : 0), 0);
  if (deficit > 0) {
    const pool = widths.reduce((a, w) => a + (w > floor ? w - floor : 0), 0) || 1;
    for (let c = 0; c < ncol; c++) widths[c] = widths[c] < floor ? floor : widths[c] - (deficit * Math.max(0, widths[c] - floor)) / pool;
  }
  const diff = CONTENT_W - widths.reduce((a, b) => a + b, 0);
  if (Math.abs(diff) > 0.5) widths[widths.indexOf(Math.max(...widths))] += diff;
  return { widths, cellPt, ncol };
}

function drawTable(doc, rows, { compact = false } = {}) {
  const { widths, cellPt, ncol } = tableWidths(doc, rows);
  const padX = 3.5, padY = compact ? 3 : 4;
  const norm = (r) => { const out = r.slice(0, ncol); while (out.length < ncol) out.push(""); return out; };
  const header = norm(rows[0] || []);
  const body = rows.slice(1).map(norm);

  const rowH = (cells) => {
    let h = 0;
    doc.fontSize(cellPt);
    for (let c = 0; c < ncol; c++) {
      const w = widths[c] - padX * 2;
      const th = doc.heightOfString(String(cells[c] || ""), { width: w, lineGap: 1.5 });
      h = Math.max(h, th);
    }
    return h + padY * 2;
  };

  const drawCells = (cells, y, head) => {
    let x = MARGIN.left;
    for (let c = 0; c < ncol; c++) {
      doc.fontSize(cellPt).fillColor(head ? "#FFFFFF" : INK);
      if (head) doc.lineWidth(0.4).strokeColor("#FFFFFF");
      doc.text(String(cells[c] || ""), x + padX, y + padY, {
        width: widths[c] - padX * 2, lineGap: 1.5, stroke: head || undefined,
      });
      x += widths[c];
    }
  };

  let y = doc.y;
  let chunkTop = y;
  const frameChunk = () => {
    if (y - chunkTop > 1) {
      doc.lineWidth(1).strokeColor(NAVY);
      doc.rect(MARGIN.left, chunkTop, CONTENT_W, y - chunkTop).stroke();
    }
  };
  if (y + rowH(header) + 20 > CONTENT_BOTTOM) { doc.addPage(); y = doc.y; chunkTop = y; }
  drawCells(header, y, true);
  y += rowH(header);
  doc.moveTo(MARGIN.left, y).lineTo(MARGIN.left + CONTENT_W, y).lineWidth(1).stroke(GOLD); // 表头金线
  let band = false;
  for (const cells of body) {
    const h = rowH(cells);
    if (y + h > CONTENT_BOTTOM) {
      frameChunk();
      doc.addPage();
      y = doc.y;
      chunkTop = y;
      drawCells(header, y, true);           // 跨页重复表头，与 docx 行为一致
      y += rowH(header);
      doc.moveTo(MARGIN.left, y).lineTo(MARGIN.left + CONTENT_W, y).lineWidth(1).stroke(GOLD);
    }
    if (band) doc.rect(MARGIN.left, y, CONTENT_W, h).fill(BAND);
    drawCells(cells, y, false);
    y += h;
    band = !band;
  }
  frameChunk();
  doc.y = y + 12;
  doc.x = MARGIN.left;
}

function renderBlocks(doc, blocks, { onHeading = null, compact = false } = {}) {
  let olN = 0;
  let prevOl = false;
  for (const b of blocks) {
    if (b.type === "table") { drawTable(doc, b.rows, { compact }); prevOl = false; continue; }
    if (b.type === "h") {
      drawHeading(doc, b);
      if (onHeading) onHeading(b, doc.bufferedPageRange().count);
      prevOl = false;
      continue;
    }
    if (b.type === "ul") { renderParagraph(doc, "· " + b.text, { indent: false, gapAfter: 4 }); prevOl = false; continue; }
    if (b.type === "ol") {
      if (!prevOl) olN = 0;
      olN += 1;
      renderParagraph(doc, `${olN}. ${b.text}`, { indent: false, gapAfter: 4 });
      prevOl = true;
      continue;
    }
    renderParagraph(doc, b.text, { color: b.type === "quote" ? MUTED : INK, indent: b.type !== "quote" });
    prevOl = false;
  }
}

/* ───────────── 单趟渲染 ───────────── */
async function renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, tocNums = null, collectToc = false }) {
  const doc = new PDFDocument({
    size: "A4",
    margins: MARGIN,
    bufferPages: true,
    info: {
      Title: `${company || "研究报告"}${versionLabel ? " · " + versionLabel : ""}深度研究报告`,
      Author: "梦工场投资研究组",
      Creator: "梦工场官网 · 经典狠值系列",
    },
  });
  doc.registerFont("CN", FONT_PATH);
  doc.font("CN");
  const bodyBlocks = parseBlocks(markdown);
  const frontBlocks = frontMarkdown ? parseBlocks(frontMarkdown) : [];

  // 封面（三种路径与 docx 一致：无图=品牌封面；单张 A4 比例图=整页图；1~3 张图=画廊）
  const images = [];
  for (const item of coverImages || []) {
    const buf = Buffer.isBuffer(item) ? item : item?.data;
    if (!Buffer.isBuffer(buf) || !buf.length) continue;
    try { images.push(doc.openImage(buf)); } catch { /* 认不出的图不猜，退回品牌封面 */ }
  }
  const cover = images.slice(0, 3);
  const preset = cover.length === 1 && Math.abs(cover[0].width / cover[0].height - 0.707) < 0.08;
  if (!cover.length) drawBrandCover(doc, { company, series, versionLabel });
  else if (preset) doc.image(cover[0], 0, 0, { width: PAGE_W, height: PAGE_H });
  else drawGalleryCover(doc, { images: cover, company, series, versionLabel });
  doc.addPage();

  // 报告说明
  if (frontBlocks.length) {
    renderBlocks(doc, frontBlocks, { compact: true });
    doc.addPage();
  }

  // 目录（真实页码来自第一遍收集；第一遍用 00 占位，行数与第二遍一致，分页稳定）
  const entries = bodyBlocks.filter(b => b.type === "h" && b.level <= tocMaxLevel);
  const tocPages = Math.max(1, Math.ceil(Math.max(entries.length, 1) / TOC_PER_PAGE));
  doc.fontSize(16).fillColor(NAVY).lineWidth(0.8).strokeColor(NAVY);
  doc.text("目  录", 0, doc.y + 4, { width: PAGE_W, align: "center", lineBreak: false, stroke: true });
  doc.moveTo(MARGIN.left, doc.y + 10).lineTo(MARGIN.left + CONTENT_W, doc.y + 10).lineWidth(1).stroke(GOLD);
  doc.y += 30;
  for (const e of entries) {
    const indent = (Math.min(e.level, 3) - 1) * 17;
    const title = String(e.text).slice(0, 38);
    const page = tocNums ? tocNums.get(String(e.text) + "@" + e.level) : null;
    const numStr = page == null ? "00" : String(page);
    doc.fontSize(10.5).fillColor(e.level === 1 ? INK : MUTED);
    const x = MARGIN.left + indent;
    doc.text(title, x, doc.y, { width: CONTENT_W - indent, lineBreak: false });
    const titleW = Math.min(doc.widthOfString(title), CONTENT_W - indent - 30);
    doc.fontSize(9).fillColor("#B9C4D0");
    let dots = "";
    while (dots.length < 90 && doc.widthOfString(dots + "·") < CONTENT_W - indent - titleW - 26) dots += "·";
    doc.text(dots, x + titleW, doc.y + 2, { lineBreak: false });
    doc.fontSize(10.5).fillColor(e.level === 1 ? INK : MUTED);
    doc.text(numStr, MARGIN.left + CONTENT_W - 24, doc.y, { width: 24, align: "right", lineBreak: false });
    doc.x = MARGIN.left;
    doc.y += 17.5;
  }
  for (let i = 1; i < tocPages; i++) doc.addPage();
  doc.addPage();

  // 正文：页码从 1 起
  const bodyStartIdx = doc.bufferedPageRange().count;   // 正文第一页的 0-based 序号
  const collected = [];
  renderBlocks(doc, bodyBlocks, {
    onHeading: collectToc
      ? (b, absPage) => collected.push({ level: b.level, text: String(b.text), page: absPage - bodyStartIdx })
      : null,
  });

  // 页脚页码：只标正文页
  const total = doc.bufferedPageRange().count;
  for (let i = bodyStartIdx; i < total; i++) {
    doc.switchToPage(i);
    doc.fontSize(9).fillColor(MUTED);
    doc.text(`第 ${i - bodyStartIdx + 1} 页`, 0, PAGE_H - 46, { width: PAGE_W, align: "center", lineBreak: false });
  }
  doc.flushPages();

  const chunks = [];
  const done = new Promise((resolve) => doc.on("end", resolve));
  doc.on("data", (c) => chunks.push(c));
  doc.end();
  await done;
  return { buffer: Buffer.concat(chunks), bodyStartIdx, total, collected };
}

/* ───────────── 入口：两遍渲染，目录写真实页码 ───────────── */
export async function renderReportPdf({
  markdown = "",
  frontMarkdown = "",
  company = "",
  series = "经典狠值系列",
  versionLabel = "",
  coverImages = [],
  tocMaxLevel = 3,
} = {}) {
  if (!existsSync(FONT_PATH)) throw new Error(`缺少中文字体文件：${FONT_PATH}`);
  if (!String(markdown || "").trim()) throw new Error("缺少正文 Markdown，无法排版 PDF。");

  const passA = await renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, collectToc: true });
  const tocNums = new Map(passA.collected.map(e => [e.text + "@" + e.level, e.page]));
  const passB = await renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, tocNums });

  // 两遍分页应当一致；万一不一致（极端边界），用第二遍的页码再校一轮
  if (passB.total !== passA.total || passB.bodyStartIdx !== passA.bodyStartIdx) {
    const tocNums2 = new Map(passB.collected.map(e => [e.text + "@" + e.level, e.page]));
    const passC = await renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, tocNums: tocNums2 });
    return passC.buffer;
  }
  return passB.buffer;
}

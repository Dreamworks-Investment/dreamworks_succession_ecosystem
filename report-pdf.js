/* 梦工场市场专员 · 服务端 PDF 排版器
 *
 * 为什么需要它：下载栏四个格式里 .md/.html 在浏览器端就能出，.docx 走服务端完整排版，
 * 但 .pdf 之前只是打开打印窗口让访客手动「另存为 PDF」——不算真正的下载。
 * 火山引擎环境没有 Word、没有 Chromium，所以用纯 JS 的 pdfkit 做服务端排版，
 * vendored 在 vendor/（零 npm install，部署方式不变）。
 *
 * 字体：霞鹜文楷 LXGW WenKai（OFL 开源授权，可随发布包分发，与专家包的华文楷体同属楷体风格），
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

/* 正文字体：默认随包内嵌霞鹜文楷（OFL，可自由分发）。
 * 本地做版式对比时可用 MARKET_REPORT_PDF_FONT 指到系统字体（如华文宋体），
 * 但商业字体只允许本地预览，绝不能进发布包、也不能随客户 PDF 分发。 */
const FONT_PATH = process.env.MARKET_REPORT_PDF_FONT || join(HERE, "fonts/LXGWWenKai-Regular.ttf");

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
const TOC_PER_PAGE = 32;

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

/* 封面必须整页铺满、元素贴到页底（841.89pt），而 pdfkit 的 text() 一旦 y 超过
 * 「页高 - 下边距」就会自动换页——封面底部那两行（研究主体 / 系列）会被顶成
 * 一整页白纸。画封面时把当前页四边距临时归零，画完恢复，文字贴到 830pt 也不会翻页。 */
function fullBleed(doc, fn) {
  const saved = { ...doc.page.margins };
  doc.page.margins = { top: 0, bottom: 0, left: 0, right: 0 };
  try {
    fn();
  } finally {
    doc.page.margins = saved;
    doc.x = MARGIN.left;
    doc.y = MARGIN.top;
  }
}

/* ───────────── 封面（与 docx 的三个封面路径一一对应） ───────────── */
/* 加粗 = 填充一遍 + 描边叠一遍。
 * 注意：pdfkit 的 {stroke:true} 是 PDF 文字渲染模式 1（只描边、不填充），
 * 单用会画出空心字；所以必须先正常填色绘制，再在同一位置描边加粗。 */
function drawTextBold(doc, text, x, y, { size, color, lineWidth = 0.4, opts = {} } = {}) {
  doc.fontSize(size).fillColor(color);
  doc.text(text, x, y, opts);
  doc.fontSize(size).lineWidth(lineWidth).strokeColor(color);
  doc.text(text, x, y, { ...opts, stroke: true });
}

function centeredLine(doc, str, pt, color, y, { sp = 0, bold = false } = {}) {
  const opts = { width: PAGE_W, align: "center", characterSpacing: sp, lineBreak: false };
  if (bold) drawTextBold(doc, str, 0, y, { size: pt, color, lineWidth: Math.max(0.4, pt * 0.03), opts });
  else doc.fontSize(pt).fillColor(color).text(str, 0, y, opts);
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
/* 自绘断行：pdfkit 的 text() 连续文本链（continued）跨页时会把剩余高度算错——
 * 实测一页明明还有十行空白就提前翻页、句子却续到下一页，读者看到的就是「大段空白」。
 * 所以正文一律自己断行：逐 token 测宽 → 贪心补齐 → 逐行按基线定位绘制。
 * 加粗仍是描边（不影响字宽），行高、首行缩进、段后距都由这里精确控制。 */
const CJK_CH = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/;

function tokenize(text) {
  const tokens = [];
  let buf = "";
  for (const ch of String(text || "")) {
    if (CJK_CH.test(ch) || ch === " ") {
      if (buf) { tokens.push(buf); buf = ""; }
      tokens.push(ch);
    } else {
      buf += ch;
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

/* 行首禁则：这些标点不能出现在行首，遇到就让上一行多收一格 */
const NO_LINE_START = /^[，。、；：？！）》」』】%‰”’,.;:?!)\]}]$/;

function drawParagraph(doc, segs, {
  size = BODY_SIZE,
  color = INK,
  bold = false,
  lineHeight = Math.round(BODY_SIZE * 1.35 * 10) / 10,
  gapAfter = 6,
  firstIndent = 0,
} = {}) {
  doc.fontSize(size);
  const stream = [];
  for (const seg of segs) {
    for (const tk of tokenize(seg.t)) stream.push({ t: tk, bold: bold || seg.bold });
  }
  if (!stream.length) return;

  // 贪心断行：逐 token 测宽，超出版心就换行（含行首禁则回退一格）
  const lines = [];
  let cur = [];
  let curW = 0;
  let limit = CONTENT_W - firstIndent;
  for (let i = 0; i < stream.length; i++) {
    const tk = stream[i];
    const w = doc.widthOfString(tk.t);
    if (curW + w > limit + 0.2 && cur.length) {
      // 行首禁则：本 token 是标点就允许溢出这一格；否则换行
      if (NO_LINE_START.test(tk.t)) {
        cur.push({ ...tk, w });
        curW += w;
        continue;
      }
      lines.push(cur);
      cur = [];
      curW = 0;
      limit = CONTENT_W;
    }
    cur.push({ ...tk, w });
    curW += w;
  }
  if (cur.length) lines.push(cur);

  let y = doc.y;
  for (let li = 0; li < lines.length; li++) {
    if (y + lineHeight > CONTENT_BOTTOM) {
      doc.addPage();
      y = MARGIN.top;
    }
    let x = MARGIN.left + (li === 0 ? firstIndent : 0);
    let run = "";
    let runBold = lines[li][0].bold;
    const emit = () => {
      if (!run) return;
      if (runBold) {
        drawTextBold(doc, run, x, y, { size, color, lineWidth: Math.max(0.35, size * 0.04), opts: { lineBreak: false } });
      } else {
        doc.fontSize(size).fillColor(color).text(run, x, y, { lineBreak: false });
      }
      x += doc.widthOfString(run);
      run = "";
    };
    for (const tk of lines[li]) {
      if (tk.bold !== runBold) { emit(); runBold = tk.bold; }
      run += tk.t;
    }
    emit();
    y += lineHeight;
  }
  doc.x = MARGIN.left;
  doc.y = y + gapAfter;
}

function renderParagraph(doc, text, { size = BODY_SIZE, color = INK, indent = true, mode = "lead", gapAfter = 6 } = {}) {
  drawParagraph(doc, segments(text, mode), {
    size,
    color,
    gapAfter,
    firstIndent: indent ? size * 2 : 0,     // 首行缩进两字符，与 docx 的 420 twips 一致
    lineHeight: Math.round(size * 1.35 * 10) / 10,
  });
}

function drawHeading(doc, block) {
  const conf = { 1: [16, NAVY, 22], 2: [13, NAVY_DEEP, 15], 3: [11.5, NAVY_SOFT, 9] }[Math.min(block.level, 3)];
  const [size, color, before] = conf;
  const lineH = Math.round(size * 1.4 * 10) / 10;
  // keepNext：标题至少与后文两行同页，放不下就推到新页
  if (doc.y + lineH + 36 > CONTENT_BOTTOM) doc.addPage();
  else doc.y += Math.max(6, before * 0.6);
  drawParagraph(doc, segments(block.text, "none"), {
    size,
    color,
    bold: true,
    lineHeight: lineH,
    gapAfter: block.level === 1 ? 8 : 6,
    firstIndent: 0,
  });
  if (block.level === 1) {
    doc.moveTo(MARGIN.left, doc.y - 6).lineTo(MARGIN.left + CONTENT_W, doc.y - 6).lineWidth(1).stroke(GOLD);
    doc.y += 4;
  }
  doc.x = MARGIN.left;
}

function tableWidths(doc, rows) {
  const ncol = Math.max(...rows.map(r => r.length));
  const cellPt = 9.5;
  doc.fontSize(cellPt);
  const MIN_COL = 46;                    // 最窄列：保证「增长率G」这类短标签一行放得下
  const ideal = [];
  const floors = [];
  for (let c = 0; c < ncol; c++) {
    const hdr = String(rows[0]?.[c] || "");
    const hW = doc.widthOfString(hdr);
    let dW = 0;
    for (let r = 1; r < rows.length; r++) {
      const w = doc.widthOfString(String(rows[r][c] || ""));
      if (w > dW) dW = w;
    }
    // 数据再长也只按最多 34% 版心给：长文本本来就该折行
    const capped = Math.min(dW, CONTENT_W * 0.34);
    ideal.push(Math.max(hW, capped, MIN_COL) + 8);
    floors.push(Math.max(MIN_COL, hW * 0.85) + 8);
  }
  const sum = ideal.reduce((a, b) => a + b, 0);
  const widths = sum > CONTENT_W ? ideal.map(w => (w * CONTENT_W) / sum) : ideal;
  // 抬下限：缺口按比例从高于下限的列扣回（最多 12 轮，与 docx 排版器同一套算法）
  for (let round = 0; round < 12; round++) {
    const small = [];
    for (let c = 0; c < ncol; c++) if (widths[c] < floors[c] - 0.5) small.push(c);
    if (!small.length) break;
    const deficit = small.reduce((a, c) => a + (floors[c] - widths[c]), 0);
    for (const c of small) widths[c] = floors[c];
    const donors = [];
    for (let c = 0; c < ncol; c++) if (widths[c] > floors[c] + 1) donors.push(c);
    const pool = donors.reduce((a, c) => a + (widths[c] - floors[c]), 0) || 1;
    for (const c of donors) widths[c] -= (deficit * (widths[c] - floors[c])) / pool;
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
      // 表头：深蓝底 + 白字（底色必须画，否则白字画在白纸上 = 表头消失）
      if (head) doc.rect(x, y, widths[c], rowH(cells)).fill(NAVY);
      const cellOpts = { width: widths[c] - padX * 2, lineGap: 1.5 };
      if (head) {
        drawTextBold(doc, String(cells[c] || ""), x + padX, y + padY, { size: cellPt, color: "#FFFFFF", lineWidth: 0.4, opts: cellOpts });
      } else {
        doc.fontSize(cellPt).fillColor(INK).text(String(cells[c] || ""), x + padX, y + padY, cellOpts);
      }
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
async function renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, tocNums = null, collectToc = false, fontPath = FONT_PATH }) {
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
  doc.registerFont("CN", fontPath);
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
  const pagesBeforeCover = doc.bufferedPageRange().count;
  fullBleed(doc, () => {
    if (!cover.length) drawBrandCover(doc, { company, series, versionLabel });
    else if (preset) doc.image(cover[0], 0, 0, { width: PAGE_W, height: PAGE_H });
    else drawGalleryCover(doc, { images: cover, company, series, versionLabel });
  });
  // 硬性断言：封面必须停在开篇那一页上，不能被文字溢出顶出新页。
  // 多一页就是「封面后面整页空白」那个事故，宁可 500 也不出废稿。
  if (doc.bufferedPageRange().count !== pagesBeforeCover) {
    throw new Error(`封面排版异常：封面多占了 ${doc.bufferedPageRange().count - pagesBeforeCover} 页（应恰好 1 页）`);
  }
  doc.addPage();

  // 报告说明
  if (frontBlocks.length) {
    renderBlocks(doc, frontBlocks, { compact: true });
    doc.addPage();
  }

  // 目录（真实页码来自第一遍收集；第一遍用 00 占位，行数与第二遍一致，分页稳定）
  const entries = bodyBlocks.filter(b => b.type === "h" && b.level <= tocMaxLevel);
  const tocPages = Math.max(1, Math.ceil(Math.max(entries.length, 1) / TOC_PER_PAGE));
  const pagesBeforeToc = doc.bufferedPageRange().count;
  // 目录逐行排：用显式游标 ty 记账。pdfkit 的 text() 自己也会推进 doc.y，
  // 再手动 += 一次会把行高记成两倍，目录被撑成两倍页数。
  let ty = doc.y;
  doc.fontSize(16).fillColor(NAVY).lineWidth(0.8).strokeColor(NAVY);
  const tocTitleW = doc.widthOfString("目  录");
  drawTextBold(doc, "目  录", (PAGE_W - tocTitleW) / 2, ty + 4, { size: 16, color: NAVY, lineWidth: 0.6, opts: { lineBreak: false } });
  doc.moveTo(MARGIN.left, ty + 40).lineTo(MARGIN.left + CONTENT_W, ty + 40).lineWidth(1).stroke(GOLD);
  ty += 58;
  for (let i = 0; i < entries.length; i++) {
    if (i > 0 && i % TOC_PER_PAGE === 0) {
      doc.addPage();
      ty = MARGIN.top;
    }
    const e = entries[i];
    const indent = (Math.min(e.level, 3) - 1) * 17;
    const title = String(e.text).slice(0, 38);
    const page = tocNums ? tocNums.get(String(e.text) + "@" + e.level) : null;
    const numStr = page == null ? "00" : String(page);
    const x = MARGIN.left + indent;
    doc.fontSize(10.5).fillColor(e.level === 1 ? INK : MUTED);
    doc.text(title, x, ty, { width: CONTENT_W - indent - 30, lineBreak: false, ellipsis: true });
    const titleW = Math.min(doc.widthOfString(title), CONTENT_W - indent - 30);
    doc.fontSize(9).fillColor("#B9C4D0");
    let dots = "";
    while (dots.length < 90 && doc.widthOfString(dots + "·") < CONTENT_W - indent - titleW - 26) dots += "·";
    doc.text(dots, x + titleW, ty + 2, { lineBreak: false });
    doc.fontSize(10.5).fillColor(e.level === 1 ? INK : MUTED);
    doc.text(numStr, MARGIN.left + CONTENT_W - 24, ty, { width: 24, align: "right", lineBreak: false });
    ty += 17.5;
  }
  doc.y = ty;
  // 目录第一页就是当前页，所以只应再新增 tocPages - 1 页
  if (doc.bufferedPageRange().count !== pagesBeforeToc + tocPages - 1) {
    throw new Error(`目录排版异常：目录占了 ${doc.bufferedPageRange().count - pagesBeforeToc + 1} 页（预期 ${tocPages} 页）`);
  }
  doc.addPage();

  // 正文：页码从 1 起
  // 正文第一页的页码（1-based）：addPage 之后 count 就是当前页的绝对页号
  const bodyFirstPageNo = doc.bufferedPageRange().count;
  const collected = [];
  renderBlocks(doc, bodyBlocks, {
    onHeading: collectToc
      ? (b, absPage) => collected.push({ level: b.level, text: String(b.text), page: absPage - bodyFirstPageNo + 1 })
      : null,
  });

  // 页脚页码：只标正文页
  // 页码画在页底 46pt 处——已在 pdfkit 的内容区（页高-下边距）之下，
  // 必须把该页下边距临时归零，否则每画一次页码就多出一页空白。
  const total = doc.bufferedPageRange().count;
  const bodyStartIdx = bodyFirstPageNo - 1;            // 0-based，供页码绘制循环使用
  for (let i = bodyStartIdx; i < total; i++) {
    doc.switchToPage(i);
    const saved = { ...doc.page.margins };
    doc.page.margins = { ...saved, bottom: 0 };
    doc.fontSize(9).fillColor(MUTED);
    doc.text(`第 ${i - bodyStartIdx + 1} 页`, 0, PAGE_H - 46, { width: PAGE_W, align: "center", lineBreak: false });
    doc.page.margins = saved;
  }
  // 硬性断言：画页码不能新增页面（曾因页码落在内容区下方，每页都多出一张空白页）
  if (doc.bufferedPageRange().count !== total) {
    throw new Error(`页脚排版异常：画页码多出了 ${doc.bufferedPageRange().count - total} 页`);
  }
  doc.flushPages();

  const chunks = [];
  const done = new Promise((resolve) => doc.on("end", resolve));
  doc.on("data", (c) => chunks.push(c));
  doc.end();
  await done;
  return { buffer: Buffer.concat(chunks), bodyStartIdx: bodyFirstPageNo, total, collected };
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
  fontPath = FONT_PATH,        // 仅供字体对比工具用；线上不传，永远是包内字体
} = {}) {
  if (!existsSync(fontPath)) throw new Error(`缺少中文字体文件：${fontPath}`);
  if (!String(markdown || "").trim()) throw new Error("缺少正文 Markdown，无法排版 PDF。");

  const passA = await renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, collectToc: true, fontPath });
  const tocNums = new Map(passA.collected.map(e => [e.text + "@" + e.level, e.page]));
  const passB = await renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, tocNums, fontPath });

  // 两遍分页应当一致；万一不一致（极端边界），用第二遍的页码再校一轮
  if (passB.total !== passA.total || passB.bodyStartIdx !== passA.bodyStartIdx) {
    const tocNums2 = new Map(passB.collected.map(e => [e.text + "@" + e.level, e.page]));
    const passC = await renderPass({ markdown, frontMarkdown, company, series, versionLabel, coverImages, tocMaxLevel, tocNums: tocNums2, fontPath });
    return passC.buffer;
  }
  return passB.buffer;
}

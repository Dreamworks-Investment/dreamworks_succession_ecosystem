/* 梦工场市场专员 · 服务端报告排版器（纯 Node，零依赖）
 *
 * 为什么需要它
 * ------------
 * 浏览器里那份 js/report-export.js 只会拼一个"光板"docx：没有封面、没有目录、没有表格、
 * 没有页码，段落也没有样式。用户点"生成 .docx"拿到的是一份勉强能看的东西，跟专家精修的
 * 版式差得很远。而市场专员跑的专家在云端沙箱里，拿不到 Word、也拿不到本机编辑器，
 * 没法在那里排版。
 *
 * 所以排版放在服务端做：专家负责内容（改写、去 AI 腔、缺数据收敛），本模块负责版式。
 * 规格与 skills/report-converter/scripts/build_docx_portable.py 一一对应：
 *   A4 / 上下 62pt、左右 68pt / 正文华文楷体 11pt / 行距 1.35
 *   封面（整页图 / 无图时深蓝金品牌封面）→ 报告说明（正好一页）→ 目录（TOC 域，打开自动刷新）→ 正文（页码从 1 起）
 *   表格：外框 7F8FA6 粗线、内部 D6DDE6 细线、表头底色 DCE6F1、隔行 F7F9FC、表头跨页重复
 *
 * 目录页码无法在服务端算（没有排版引擎），因此写入真正的 TOC 域并把 settings.xml 的
 * updateFields 置为 true：用户用 Word / WPS 打开时自动刷新，打开即正确，不需要按 F9。
 */
import { readFileSync } from "node:fs";

const FONT = "华文楷体";
const FONT_ASCII = "Calibri";
const DARK = "1A1A1A";
const GRAY = "595959";

/* 品牌色：取自官网 css（--final-navy #071c33 / --final-navy-soft #0d2b48 / --final-gold #e1b92f）。
 * 落到纸质报告上做了压饱和处理——屏幕上的亮金 #E1B92F 印在米白纸面上会发飘，
 * 换成略深的 #C8A02A；正文仍用近黑，避免整页深蓝影响阅读。 */
const NAVY = "0D2B48";        // 主深蓝：H1、表头底、表格外框、封面主标题
const NAVY_DEEP = "071C33";   // 深蓝底色：H2
const NAVY_SOFT = "16395E";   // 浅一档深蓝：H3
const GOLD = "C8A02A";        // 金：分隔线、系列名
const GOLD_LIGHT = "E1B92F";  // 亮金：封面点缀

const TW = 1440;            // 1 英寸 = 1440 twips
const USABLE = 9186;        // 版心宽 twips（A4 595.3pt - 68pt*2）
const PW = 11906, PH = 16838;   // A4 twips
const MTB = 1240, MLR = 1360;   // 上下 62pt / 左右 68pt
const HDR_DIST = 600, FTR_DIST = 680;

// 表头：深蓝底 + 白字；隔行用极淡的冷灰蓝，保证打印出来不脏
const HDR_FILL = NAVY;
const HDR_TEXT = "FFFFFF";
const BAND_FILL = "F5F8FB";
const TBL_OUTLINE = NAVY;
const TBL_INNER = "D9E0E8";
const TBL_HDR_RULE = GOLD;   // 表头与数据之间的那条金线

/* ───────────── zip（store 模式，够用且零依赖） ───────────── */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function zipStore(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);           // UTF-8 文件名标志
    local.writeUInt16LE(0, 8);                // store
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt16LE(0, 12);
    cen.writeUInt16LE(0, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuf, end]);
}

/* ───────────── 文本工具 ───────────── */
function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function drawWidth(text) {
  let w = 0;
  for (const ch of String(text || "")) {
    const code = ch.codePointAt(0);
    w += code > 0x2e80 ? 2 : 1;
  }
  return w;
}

/* ───────────── 行内加粗 ───────────── */
const BOLD_RE = /\*\*(.+?)\*\*/g;

function runs(text, { size = null, allBold = false, mode = "lead", color = null } = {}) {
  const out = [];
  const rPr = (bold) => {
    let s = "<w:rPr>";
    s += `<w:rFonts w:ascii="${FONT_ASCII}" w:hAnsi="${FONT_ASCII}" w:eastAsia="${FONT}"/>`;
    if (bold || allBold) s += "<w:b/>";
    if (color) s += `<w:color w:val="${color}"/>`;
    if (size) s += `<w:sz w:val="${Math.round(size * 2)}"/><w:szCs w:val="${Math.round(size * 2)}"/>`;
    return s + "</w:rPr>";
  };
  const push = (txt, bold) => {
    if (!txt) return;
    out.push(`<w:r>${rPr(bold)}<w:t xml:space="preserve">${esc(txt)}</w:t></w:r>`);
  };
  let pos = 0;
  let m;
  BOLD_RE.lastIndex = 0;
  while ((m = BOLD_RE.exec(text)) !== null) {
    let keep = true;
    if (mode === "none") {
      // 表格数据行不许有任何加粗（与 fix_bold.py 同一条规矩：加粗只留表头 + 段首引导词）
      keep = false;
    } else if (mode === "lead") {
      const tail = m[1].replace(/\s+$/, "");
      keep = m.index === 0 && (m.index + m[0].length >= text.length || /[：:]$/.test(tail));
    }
    push(text.slice(pos, m.index), false);
    push(m[1], keep);
    pos = m.index + m[0].length;
  }
  push(text.slice(pos), false);
  return out.join("");
}

/* ───────────── 段落 ───────────── */
function para(inner, pPr = "") {
  return `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ""}${inner}</w:p>`;
}

function spacing({ before = null, after = null, line = null, rule = "auto" } = {}) {
  let s = "<w:spacing";
  if (before != null) s += ` w:before="${Math.round(before * 20)}"`;
  if (after != null) s += ` w:after="${Math.round(after * 20)}"`;
  if (line != null) s += ` w:line="${Math.round(line)}" w:lineRule="${rule}"`;
  return s + "/>";
}

/* ───────────── 表格 ───────────── */
// 这里逐条对齐 postprocess_docx.py 的四段后处理，缺一段页数就会跑偏（实测差 8 页）：
//   ① fix_tables          —— 表头字数驱动的列宽、表头两行不竖排单字
//   ② rebalance_wide_tables —— ≥7 列的宽表按数据长度重分配（9.5pt 才塞得下）
//   ③ relax_tall_rows     —— 按真实列宽估算折行数，超过 7 行的行放行跨页
//   ④ fix_table_keep      —— ≤5 行的短表整表绑定，表头不留页底
// 只做 ① 时：宽表按 11pt 排，折行暴涨；长行 cantSplit 把整行推到下一页，上一页留大片白。
const CHAR_TW = 215.0;       // 中文 11pt 约 215 twips/字
const MARGIN_TW = 160.0;     // 单元格左右内边距合计（POST 阶段 70+70，留余量）
const SAFE = 1.04;
const HARD_W = 480;          // 绝对红线：任何列不得窄于 480 twips
const MINW = 800;            // 与 --min 800 对齐

function headerDrivenWidths(hdrs, dataNeed, ncol) {
  const ideal = [];
  const floors = [];
  for (let c = 0; c < ncol; c++) {
    const hl = hdrs[c].length;
    const one = hl * CHAR_TW * SAFE + MARGIN_TW;
    const wHdr = one <= USABLE * 0.28 ? one : Math.ceil(hl / 2) * CHAR_TW * SAFE + MARGIN_TW;
    const wData = dataNeed[c] * CHAR_TW * SAFE * 0.85 + MARGIN_TW;
    ideal.push(Math.max(wHdr, wData, 2 * CHAR_TW + MARGIN_TW));
    const floorHdr = Math.ceil(hl / 2) * CHAR_TW * SAFE + MARGIN_TW;
    floors.push(Math.max(2 * CHAR_TW * SAFE + MARGIN_TW, floorHdr, MINW * 0.6));
  }

  const sumIdeal = ideal.reduce((a, b) => a + b, 0);
  let widths = sumIdeal > USABLE ? ideal.map((w) => (w * USABLE) / sumIdeal) : ideal.slice();

  // 抬下限：缺口按比例从"高于下限"的列扣回来，最多 12 轮
  for (let round = 0; round < 12; round++) {
    const small = [];
    for (let c = 0; c < ncol; c++) if (widths[c] < floors[c] - 1) small.push(c);
    if (!small.length) break;
    const deficit = small.reduce((a, c) => a + (floors[c] - widths[c]), 0);
    for (const c of small) widths[c] = floors[c];
    const donors = [];
    for (let c = 0; c < ncol; c++) if (widths[c] > floors[c] + 40) donors.push(c);
    const tot = donors.reduce((a, c) => a + (widths[c] - floors[c]), 0) || 1;
    for (const c of donors) widths[c] -= (deficit * (widths[c] - floors[c])) / tot;
  }

  let sum = widths.reduce((a, b) => a + b, 0);
  if (sum > USABLE + 2) {
    const scale = USABLE / sum;
    widths = widths.map((w) => Math.max(HARD_W, w * scale));
  }
  const diff = USABLE - widths.reduce((a, b) => a + b, 0);
  if (Math.round(diff)) {
    const k = widths.indexOf(Math.max(...widths));
    widths[k] += diff;
  }

  if (widths.some((w) => w < HARD_W)) {
    const need = widths.filter((w) => w < HARD_W).reduce((a, w) => a + (HARD_W - w), 0);
    widths = widths.map((w) => Math.max(HARD_W, w));
    const donors = [];
    for (let c = 0; c < ncol; c++) if (widths[c] > HARD_W * 2) donors.push(c);
    const tot = donors.reduce((a, c) => a + (widths[c] - HARD_W * 2), 0) || 1;
    for (const c of donors) widths[c] -= (need * (widths[c] - HARD_W * 2)) / tot;
    widths = widths.map((w) => Math.round(Math.max(HARD_W, w)));
    const k = widths.indexOf(Math.max(...widths));
    widths[k] += USABLE - widths.reduce((a, b) => a + b, 0);
  }
  return widths.map((w) => Math.round(w));
}

// 宽表（≥7 列）：每行至少能放 4 个字，单列最多占版心 32%。
// 「短表头 + 长数据」的列（行业均值 / 5 年均值）在通用算法下会被压到 573twips，
// 渲染出来一个字一行竖排，必须按数据长度重分配。
function wideWidths(cells, hdrs, ncol) {
  const charTw = 9.5 * 20 * 1.04;
  const scores = [];
  for (let c = 0; c < ncol; c++) {
    const lens = [];
    for (let r = 1; r < cells.length; r++) {
      const n = cells[r][c].trim().length;
      if (n) lens.push(n);
    }
    const mx = lens.length ? Math.max(...lens) : 0;
    const avg = lens.length ? lens.reduce((a, b) => a + b, 0) / lens.length : 0;
    const dataNeed = 0.35 * avg + 0.65 * mx;
    scores.push(Math.max(1, 0.75 * dataNeed + 0.25 * hdrs[c].length));
  }
  const tot = scores.reduce((a, b) => a + b, 0) || 1;
  let ws = scores.map((s) => (USABLE * s) / tot);

  // 列数太多时（11 列以上）版心放不下所有下限，必须把下限压到 版心/列数，
  // 否则"补差额"会把某一列压到 182twips。
  const floorW = Math.max(573, Math.min(4 * charTw + 110, USABLE / ncol));
  const capW = USABLE * 0.32;

  for (let round = 0; round < 12; round++) {
    const over = [];
    const under = [];
    for (let c = 0; c < ncol; c++) {
      if (ws[c] > capW) over.push(c);
      if (ws[c] < floorW) under.push(c);
    }
    if (!over.length && !under.length) break;
    const surplus = over.reduce((a, c) => a + (ws[c] - capW), 0);
    const deficit = under.reduce((a, c) => a + (floorW - ws[c]), 0);
    for (const c of over) ws[c] = capW;
    for (const c of under) ws[c] = floorW;
    const delta = deficit - surplus;
    if (delta > 0) {
      const donors = [];
      for (let c = 0; c < ncol; c++) if (ws[c] > floorW + 30) donors.push(c);
      const pool = donors.reduce((a, c) => a + (ws[c] - floorW), 0) || 1;
      for (const c of donors) ws[c] -= (delta * (ws[c] - floorW)) / pool;
    } else if (delta < 0) {
      const takers = [];
      for (let c = 0; c < ncol; c++) if (ws[c] > floorW && ws[c] < capW) takers.push(c);
      const pool = takers.reduce((a, c) => a + (capW - ws[c]), 0) || 1;
      for (const c of takers) ws[c] += (-delta * (capW - ws[c])) / pool;
    }
  }

  // 收口：总和严格等于版心，任何列不破 573twips 底线
  const scale = USABLE / (ws.reduce((a, b) => a + b, 0) || 1);
  ws = ws.map((w) => w * scale);
  for (let c = 0; c < ncol; c++) {
    if (ws[c] < 573) {
      const need = 573 - ws[c];
      ws[c] = 573;
      const donors = [];
      for (let k = 0; k < ncol; k++) if (ws[k] > 593) donors.push(k);
      const pool = donors.reduce((a, k) => a + (ws[k] - 573), 0) || 1;
      for (const k of donors) ws[k] -= (need * (ws[k] - 573)) / pool;
    }
  }
  ws = ws.map((w) => Math.round(w));
  const diff = USABLE - ws.reduce((a, b) => a + b, 0);
  if (diff) ws[ws.indexOf(Math.max(...ws))] += diff;
  return ws;
}

function tableXml(rows, { compact = false, front = null } = {}) {
  if (!rows.length) return "";
  const ncol = Math.max(...rows.map((r) => r.length));
  const cells = rows.map((r) => {
    const out = [];
    for (let i = 0; i < ncol; i++) out.push(r[i] == null ? "" : String(r[i]));
    return out;
  });
  const hdrs = cells[0].map((c) => c.trim());
  const wide = !compact && ncol >= 7;

  // ── 列宽 ──
  let widths;
  if (compact) {
    // 报告说明页：窄标签列 + 宽内容列（内容多为长句，均分会频繁换行撑高）
    if (ncol === 2) {
      widths = [1500, USABLE - 1500];
    } else {
      const w = Math.round(USABLE / ncol);
      widths = Array.from({ length: ncol }, () => w);
      widths[ncol - 1] += USABLE - w * ncol;
    }
  } else if (wide) {
    widths = wideWidths(cells, hdrs, ncol);
  } else {
    const dataNeed = [];
    for (let c = 0; c < ncol; c++) {
      const vals = [];
      for (let r = 1; r < cells.length; r++) {
        const n = cells[r][c].trim().length;
        if (n) vals.push(n);
      }
      const mx = vals.length ? Math.max(...vals) : 0;
      const avg = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
      dataNeed.push(0.35 * avg + 0.65 * mx);
    }
    widths = headerDrivenWidths(hdrs, dataNeed, ncol);
  }

  // ── 字号 / 行距 / 内边距 ──
  // 普通表与正文同为 11pt（避免"字太小"），只把 1.35 收到 1.12、段前后清零；
  // 宽表收到 9.5pt / 1.0，这是宽表专业排版的常规做法，能显著减少折行。
  const fontSize = compact ? (front?.size ?? 10.5) : wide ? 9.5 : 11;
  const leading = compact ? (front?.leading ?? 1.25) : wide ? 1.0 : 1.12;
  const marLR = compact ? 30 : wide ? 50 : 70;
  const marTB = compact ? 30 : wide ? 20 : 30;
  const lineTw = Math.round(240 * leading);

  // ── 断行策略 ──
  // 只看文本长度会漏判：9 列财务表里 20 字放在 574twips 的窄列会折 10 行，
  // 却因为 <=42 字被判"短行"加了 cantSplit，整行被推到下一页留一大片白。
  // 所以按「真实列宽 + 真实字号」估算折行数，超过 7 行一律允许跨页。
  const charTw = fontSize * 20 * 1.04;
  const shortTable = !compact && cells.length <= 5;   // ④ 短表整表绑定
  const allowSplit = cells.map((row, ri) => {
    if (ri === 0 || compact) return false;            // 表头永不拆
    let maxLines = 1;
    for (let j = 0; j < ncol; j++) {
      let disp = 0;
      for (const ch of row[j]) disp += ch.codePointAt(0) > 0x2e80 ? 1 : 0.55;
      const cpl = Math.max(1, (widths[j] - 110) / charTw);
      maxLines = Math.max(maxLines, Math.ceil(disp / cpl));
    }
    return maxLines > 7;
  });

  const border = (edge, sz, color) =>
    `<w:${edge} w:val="single" w:sz="${sz}" w:space="0" w:color="${color}"/>`;
  const tblPr = "<w:tblPr>"
    + `<w:tblW w:w="${USABLE}" w:type="dxa"/>`
    + '<w:tblLayout w:type="fixed"/>'
    + "<w:tblBorders>"
    + border("top", 12, TBL_OUTLINE) + border("left", 12, TBL_OUTLINE)
    + border("bottom", 12, TBL_OUTLINE) + border("right", 12, TBL_OUTLINE)
    + border("insideH", 4, TBL_INNER) + border("insideV", 4, TBL_INNER)
    + "</w:tblBorders>"
    + `<w:tblCellMar><w:top w:w="${marTB}" w:type="dxa"/><w:left w:w="${marLR}" w:type="dxa"/>`
    + `<w:bottom w:w="${marTB}" w:type="dxa"/><w:right w:w="${marLR}" w:type="dxa"/></w:tblCellMar>`
    + "</w:tblPr>";

  const grid = "<w:tblGrid>" + widths.map((w) => `<w:gridCol w:w="${w}"/>`).join("") + "</w:tblGrid>";

  const body = cells.map((row, ri) => {
    const trPr = "<w:trPr>" + (ri === 0 ? "<w:tblHeader/>" : "")
      + (allowSplit[ri] ? "" : "<w:cantSplit/>") + "</w:trPr>";
    // ④ 短表整表绑定：除最后一行外都 keepNext，避免被拆成两页
    const keep = ri === 0 || (shortTable && ri < cells.length - 1);
    const tcs = row.map((text, ci) => {
      const fill = ri === 0 ? HDR_FILL : ri % 2 === 1 ? BAND_FILL : null;
      // 表头：深蓝底 + 白字 + 下沿一道金线（与官网「深蓝底金线」的观感一致）；
      // 数据行只留浅色隔行，不加任何边框色块，打印出来才干净。
      const cellBorders = ri === 0
        ? `<w:tcBorders>${border("top", 12, TBL_OUTLINE)}${border("bottom", 12, TBL_HDR_RULE)}</w:tcBorders>`
        : "";
      const tcPr = "<w:tcPr>"
        + `<w:tcW w:w="${widths[ci]}" w:type="dxa"/>`
        + cellBorders
        + (fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : "")
        + '<w:vAlign w:val="center"/>'
        + `<w:tcMar><w:top w:w="${marTB}" w:type="dxa"/><w:left w:w="${marLR}" w:type="dxa"/>`
        + `<w:bottom w:w="${marTB}" w:type="dxa"/><w:right w:w="${marLR}" w:type="dxa"/></w:tcMar>`
        + "</w:tcPr>";
      const inner = runs(text, {
        size: fontSize,
        allBold: ri === 0,
        mode: ri === 0 ? "full" : "none",
        color: ri === 0 ? HDR_TEXT : null,
      });
      const pPr = (keep ? "<w:keepNext/>" : "") + spacing({ before: 0, after: 0, line: lineTw });
      return `<w:tc>${tcPr}${para(inner, pPr)}</w:tc>`;
    }).join("");
    return `<w:tr>${trPr}${tcs}</w:tr>`;
  }).join("");

  return `<w:tbl>${tblPr}${grid}${body}</w:tbl>`;
}

/* ───────────── Markdown 解析 ───────────── */
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isSepRow(cells) {
  return cells.every((c) => /^:?-{2,}:?$/.test(c.replace(/\s/g, "")) || c === "");
}

function kindOf(line) {
  const s = line.trim();
  if (!s) return "blank";
  if (/^#{1,6}\s/.test(s)) return "heading";
  if (s.startsWith("|")) return "table";
  if (s.startsWith(">")) return "quote";
  if (/^[-*]\s+/.test(s)) return "ul";
  if (/^\d+[.)、]\s*/.test(s)) return "ol";
  return "para";
}

/* parseBlocks 同时被 PDF 排版器（report-pdf.js）复用：docx 与 PDF 的正文分块口径一致 */
export function parseBlocks(markdown) {
  const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const kind = kindOf(lines[i]);
    if (kind === "blank") { i += 1; continue; }
    if (kind === "table") {
      const rows = [];
      while (i < lines.length && kindOf(lines[i]) === "table") {
        const cells = splitRow(lines[i]);
        if (!isSepRow(cells)) rows.push(cells);
        i += 1;
      }
      blocks.push({ type: "table", rows });
      continue;
    }
    if (kind === "heading") {
      const m = /^(#{1,6})\s+(.*)$/.exec(lines[i].trim());
      blocks.push({ type: "h", level: m[1].length, text: m[2].trim() });
      i += 1;
      continue;
    }
    let text = lines[i].trim();
    if (kind === "quote") text = text.replace(/^>\s?/, "");
    if (kind === "ul") text = text.replace(/^[-*]\s+/, "");
    if (kind === "ol") text = text.replace(/^\d+[.)、]\s*/, "");
    blocks.push({ type: kind === "para" ? "p" : kind, text });
    i += 1;
  }
  return blocks;
}

function blocksToXml(blocks, { listNumIds, front = null }) {
  const out = [];
  let frontTableDone = false;
  let olNumId = 0;
  let prevOl = false;
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    // 引导语不要和表格分家（pPr 子元素顺序：keepNext 必须在 numPr / spacing 之前）
    const nextIsTable = blocks[bi + 1]?.type === "table";
    if (b.type === "table") {
      // 报告说明页的表格单独紧凑处理（窄标签列 + 宽内容列），只对第一张生效
      const compact = Boolean(front) && !frontTableDone;
      if (compact) frontTableDone = true;
      out.push(tableXml(b.rows, { compact, front }));
      continue;
    }
    if (b.type === "h") {
      const id = { 1: "Heading1", 2: "Heading2", 3: "Heading3" }[b.level] || "Heading3";
      out.push(para(runs(b.text, { mode: "lead" }), `<w:pStyle w:val="${id}"/>`));
      prevOl = false;
      continue;
    }
    const isOl = b.type === "ol" && Boolean(listNumIds.decimal);
    if (isOl) {
      // 每遇到一个新的有序列表就换一个 numId（配 startOverride），编号从 1 重来
      if (!prevOl) olNumId = olNumId === 0 ? listNumIds.decimal : olNumId + 1;
    }
    const pPr = [];
    if (nextIsTable) pPr.push("<w:keepNext/>");
    if (b.type === "ul" && listNumIds.bullet) pPr.push(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${listNumIds.bullet}"/></w:numPr>`);
    if (isOl) pPr.push(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${olNumId}"/></w:numPr>`);
    if (front) {
      pPr.push(spacing({ before: 0, after: front.after, line: Math.round(240 * front.leading) }));
    } else if (b.type === "p" || b.type === "quote") {
      // 正文首行缩进 2 字符（420 twips）：与专家包两条 Python 通道
      // （postprocess_docx.py --indent-chars 2）保持一致，列表与标题不缩进。
      pPr.push('<w:ind w:firstLine="420"/>');
    }
    out.push(para(runs(b.text, { size: front ? front.size : null, mode: "lead" }), pPr.join("")));
    prevOl = isOl;
  }
  return out.join("");
}

// 有序列表的「段」数 = 每个连续 ol 段落块的首块个数，用来预生成 numId
function countOlRuns(blocks) {
  let n = 0;
  let prev = false;
  for (const b of blocks) {
    const is = b.type === "ol";
    if (is && !prev) n += 1;
    prev = is;
  }
  return n;
}

/* ───────────── 固定部件 ───────────── */
// 样式数值直接抄金标准 styles.xml，不自己拍：
//   Normal  = widowControl 关、段后 120twips、行距 324(1.35)、华文楷体 11pt
//   H1/2/3  = 段前 840/400/280，段后 280/160/120，16/13/11.5pt，keepNext+keepLines
//   TOC1-3  = 行距 300、段后继承 120、缩进 0/340/680
// 目录段后取 120 而不是 (5-lvl)*20：金标准目录每页 27 条、占 5 页，
// 按 4/3/2pt 排会变成每页 31 条只占 4 页，行距明显比金标准挤。
function stylesXml() {
  // color 传第二个参数：H1 深蓝、H2 更深、H3 浅一档；H1 下面压一条金色分隔线，
  // 全篇章节起点一眼可见（pBdr 必须排在 keepLines 之后、spacing 之前，顺序错了 Word 会报错）。
  const heading = (id, size, before, after, lvl, color, goldRule = false) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="heading ${lvl + 1}"/>`
    + '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>'
    + `<w:pPr><w:keepNext/><w:keepLines/>`
    + (goldRule ? `<w:pBdr><w:bottom w:val="single" w:sz="12" w:space="4" w:color="${GOLD}"/></w:pBdr>` : "")
    + `<w:spacing w:before="${before * 20}" w:after="${after * 20}"/>`
    + `<w:outlineLvl w:val="${lvl}"/></w:pPr>`
    + `<w:rPr><w:b/><w:color w:val="${color}"/>`
    + `<w:sz w:val="${size * 2}"/><w:szCs w:val="${size * 2}"/></w:rPr></w:style>`;

  const toc = (lvl, indent) =>
    `<w:style w:type="paragraph" w:styleId="TOC${lvl}"><w:name w:val="toc ${lvl}"/>`
    + '<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="39"/>'
    + `<w:pPr><w:spacing w:line="300" w:lineRule="auto"/>`
    + (indent ? `<w:ind w:left="${indent}"/>` : "")
    + "</w:pPr>"
    // 一级目录条目染深蓝：Word 刷新目录时会按样式重建条目，颜色从这里的 rPr 继承
    + (lvl === 1 ? `<w:rPr><w:color w:val="${NAVY}"/></w:rPr>` : "")
    + "</w:style>";

  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + "<w:docDefaults><w:rPrDefault><w:rPr>"
    + `<w:rFonts w:ascii="${FONT_ASCII}" w:hAnsi="${FONT_ASCII}" w:eastAsia="${FONT}" w:cs="${FONT_ASCII}"/>`
    + `<w:color w:val="${DARK}"/><w:sz w:val="22"/><w:szCs w:val="22"/>`
    + "</w:rPr></w:rPrDefault>"
    + '<w:pPrDefault><w:pPr><w:spacing w:line="324" w:lineRule="auto"/></w:pPr></w:pPrDefault>'
    + "</w:docDefaults>"
    // widowControl 关：否则 Word 会为了不出现孤行把整段推走，多出空白与页数
    + '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/>'
    + '<w:pPr><w:widowControl w:val="0"/><w:spacing w:after="120"/></w:pPr>'
    + `<w:rPr><w:rFonts w:ascii="${FONT_ASCII}" w:hAnsi="${FONT_ASCII}" w:eastAsia="${FONT}" w:cs="${FONT_ASCII}"/>`
    + '<w:sz w:val="22"/><w:szCs w:val="22"/></w:rPr></w:style>'
    + heading("Heading1", 16, 42, 14, 0, NAVY, true)
    + heading("Heading2", 13, 20, 8, 1, NAVY_DEEP)
    + heading("Heading3", 11.5, 14, 6, 2, NAVY_SOFT)
    + toc(1, 0)
    + toc(2, 340)
    + toc(3, 680)
    + "</w:styles>";
}

function numberingXml(olRuns = 0) {
  // 圆点必须用 Wingdings + \uf06c：换成 Symbol 字体时 F06C 没有对应字形，
  // Word 会退化显示成希腊字母 λ（实测踩过），整篇列表都变成 λ 开头。
  const bullet = '<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="singleLevel"/>'
    + '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="\uf06c"/>'
    + '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr>'
    + '<w:rPr><w:rFonts w:ascii="Wingdings" w:hAnsi="Wingdings" w:hint="default"/></w:rPr></w:lvl></w:abstractNum>';
  const decimal = '<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="singleLevel"/>'
    + '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/>'
    + '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="420" w:hanging="420"/></w:pPr></w:lvl></w:abstractNum>';
  // 每个有序列表一个独立 numId + startOverride：否则全书共用一个编号，
  // 第二个列表会接着上一个往下数（1…12 之后又来 13），必须有 restart。
  let nums = '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>';
  for (let i = 0; i <= olRuns; i++) {
    const id = 2 + i;
    nums += `<w:num w:numId="${id}"><w:abstractNumId w:val="1"/>`
      + '<w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride></w:num>';
  }
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + bullet + decimal + nums
    + "</w:numbering>";
}

function settingsXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:updateFields w:val="true"/>'
    + '<w:defaultTabStop w:val="420"/>'
    + '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word" w:val="15"/></w:compat>'
    + "</w:settings>";
}

function footerXml() {
  return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
    + '<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="0"/></w:pPr>'
    + '<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:color w:val="808080"/><w:sz w:val="18"/></w:rPr>'
    + '<w:fldChar w:fldCharType="begin"/></w:r>'
    + '<w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r>'
    + '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
    + '<w:r><w:t>1</w:t></w:r>'
    + '<w:r><w:fldChar w:fldCharType="end"/></w:r>'
    + "</w:p></w:ftr>";
}

function tocXml(maxLevel) {
  return para(
    '<w:r><w:fldChar w:fldCharType="begin" w:dirty="true"/></w:r>'
    + `<w:r><w:instrText xml:space="preserve"> TOC \\o "1-${maxLevel}" \\h \\z \\u </w:instrText></w:r>`
    + '<w:r><w:fldChar w:fldCharType="separate"/></w:r>'
    + '<w:r><w:t>打开后自动生成目录（若未刷新，右键选择「更新域」）</w:t></w:r>'
    + '<w:r><w:fldChar w:fldCharType="end"/></w:r>',
    spacing({ before: 0, after: 0, line: 240 }),
  );
}

/* 从 PNG / JPEG 头里读像素尺寸。
 * 封面图必须按原比例摆进版面：横图硬塞竖框，公司门头和产线招牌就被裁掉了。 */
function imageInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    return width && height ? { type: "png", width, height } : null;
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let off = 2;
    while (off + 9 < buffer.length) {
      if (buffer[off] !== 0xff) { off += 1; continue; }
      const marker = buffer[off + 1];
      if (marker === 0xff) { off += 1; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { off += 2; continue; }
      const len = buffer.readUInt16BE(off + 2);
      if (len < 2) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const height = buffer.readUInt16BE(off + 5);
        const width = buffer.readUInt16BE(off + 7);
        return width && height ? { type: "jpeg", width, height } : null;
      }
      off += 2 + len;
    }
  }
  return null;
}

const EMU_PER_TWIP = 635;

/** 单张内联图；宽高都以 twips 给，内部换成 EMU。 */
function drawingXml(relId, cxTwip, cyTwip, docId, name) {
  const cx = Math.round(cxTwip * EMU_PER_TWIP);
  const cy = Math.round(cyTwip * EMU_PER_TWIP);
  const label = esc(name || "cover");
  return "<w:r><w:drawing>"
    + '<wp:inline distT="0" distB="0" distL="0" distR="0">'
    + `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>`
    + `<wp:docPr id="${docId}" name="${label}"/>`
    + '<a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
    + '<a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + '<pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture">'
    + `<pic:nvPicPr><pic:cNvPr id="${docId}" name="${label}"/><pic:cNvPicPr/></pic:nvPicPr>`
    + `<pic:blipFill><a:blip r:embed="${relId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>`
    + `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>`
    + '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
    + "</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>";
}

/** 整页图封面：访客上传的就是一张排好的 A4 封面图，原样铺满。
 * 图片行必须用 exact 行距并配 2 号字的段落标记：行距继承正文的 1.35 倍时，
 * 图片行高会被放大 1.35 倍，整页图直接顶出一页，封面后面多出一页空白。 */
function coverImageXml(relId) {
  return '<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/>'
    + '<w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr></w:pPr>'
    + drawingXml(relId, PW, COVER_H, 1, "cover")
    + "</w:p>";
}

/* 品牌封面（用户没传封面图时）：深蓝整页 + 金色细线 + 亮色标题。
 *
 * 为什么画成「整页单格表格」而不是用页背景：w:background 是文档级属性，会把正文也染蓝；
 * 单格表格只覆盖封面这一节。也不用图片——服务端没有 canvas / Pillow，纯 OOXML 才画得出，
 * 而且文字保持矢量，放大不糊。规格与 build_docx_portable.py 的 brand_cover_xml() 一一对应。
 */
const COVER_BG = NAVY_DEEP;      // 整页深蓝：封面用最深那档，标题才立得住
const COVER_INK = "F4F7FB";      // 标题亮色
const COVER_MUTED = "AEBED0";    // 信息行
// 比整页少 38 twips：封面表格之后必须跟一个分节符段落，压扁后仍占 20 twips，
// 再留 18 twips 给排版引擎的取整误差。满高（16838）必然多出一页空白。
const COVER_H = 16800;
const COVER_BOTTOM = 806;   // 封面最末一行文字的底边（页底留 36pt）

function coverBrandXml(company, series, versionLabel) {
  const crun = (text, pt, color, { bold = false, sp = 0 } = {}) => {
    const sz = Math.round(pt * 2);
    let r = `<w:r><w:rPr><w:rFonts w:ascii="${FONT_ASCII}" w:hAnsi="${FONT_ASCII}" w:eastAsia="${FONT}"/>`;
    if (bold) r += "<w:b/><w:bCs/>";
    r += `<w:color w:val="${color}"/>`;
    if (sp) r += `<w:spacing w:val="${Math.round(sp * 20)}"/>`;   // 字距：模拟封面那种疏排
    r += `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`;
    r += `</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
    return r;
  };
  // 行距一律用 exact：封面不吃字体度量差异，跨机器位置才稳定
  const cpara = (inner, { before = 0, line = null, ruleInd = 0, ruleSz = 0 } = {}) => {
    let p = "<w:pPr>";
    if (ruleSz) p += `<w:pBdr><w:bottom w:val="single" w:sz="${ruleSz}" w:space="4" w:color="${GOLD}"/></w:pBdr>`;
    p += `<w:spacing w:before="${Math.round(before * 20)}" w:after="0"`;
    p += line ? ` w:line="${Math.round(line * 20)}" w:lineRule="exact"/>` : "/>";
    if (ruleInd) p += `<w:ind w:left="${ruleInd}" w:right="${ruleInd}"/>`;
    p += '<w:jc w:val="center"/></w:pPr>';
    return `<w:p>${p}${inner}</w:p>`;
  };
  // 长公司名自动缩字号：封面主标题折成两行就废了
  const fitPt = (text, size, maxPt) => {
    const width = (pt) => [...text].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e80 ? pt : pt * 0.55), 0);
    let pt = size;
    while (pt > 14 && width(pt) > maxPt) pt -= 1;
    return pt;
  };

  const name = company || "研究报告";
  const rows = [["研究对象", name], ["报告系列", series || "经典狠值系列"]];
  if (versionLabel) rows.push(["版本", versionLabel]);

  // 纵向位置全靠 space_before 手算、不用 vAlign：两行表格（内容居中 + 页脚贴底）在 Word
  // 里会在行交界处画一条 1px 浅色接缝，页脚文字还会被页边裁掉半行。行距全是 exact，
  // 高度可精确相加，于是直接算页脚该落在哪里——末行底边固定 806pt，页底留 36pt。
  const topGap = 190;
  const tpt = fitPt(name, 30, 430);
  const head = [
    [crun(`深度研究报告  ·  ${series || "经典狠值系列"}`, 10.5, GOLD, { sp: 3.8 }), topGap, 16, 0],
    ["", 9, 14, 8],                                     // 金线
    [crun(name, tpt, COVER_INK, { bold: true, sp: 1.4 }), 26, tpt * 1.22, 0],
    [crun("“确定性狠值”", 16, GOLD, { bold: true, sp: 1.0 })
      + crun(" 深度研究报告", 16, COVER_INK, { bold: true, sp: 1.0 }), 10, 22, 0],
  ];
  if (versionLabel) head.push([crun(versionLabel, 11, COVER_MUTED, { sp: 2.4 }), 12, 16, 0]);
  rows.forEach(([k, v], i) => {
    head.push([crun(k, 10.5, GOLD, { sp: 1.2 }) + crun("　　" + v, 10.5, COVER_MUTED, { sp: 0.6 }),
      i === 0 ? 132 : 0, 19, 0]);
  });

  const used = head.reduce((a, [, b, ln]) => a + b + ln, 0);
  const footH = 14 + 8 + 14;
  const gapFoot = Math.max(60, COVER_BOTTOM - used - footH);
  const ftag = [series || "经典狠值系列", versionLabel].filter(Boolean).join("  ·  ");

  let inner = head.map(([runs, b, ln, rule]) =>
    cpara(runs, { before: b, line: ln, ruleInd: rule ? 2980 : 0, ruleSz: rule })).join("");
  inner += cpara("", { before: gapFoot, line: 14, ruleInd: 2980, ruleSz: 8 });
  inner += cpara(crun(ftag, 9.5, COVER_MUTED, { sp: 2.0 }), { before: 8, line: 14 });

  const none = ["top", "left", "bottom", "right", "insideH", "insideV"]
    .map((s) => `<w:${s} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`).join("");
  return "<w:tbl><w:tblPr>"
    + `<w:tblW w:w="${PW}" w:type="dxa"/><w:tblLayout w:type="fixed"/>`
    + `<w:tblBorders>${none}</w:tblBorders>`
    + '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/>'
    + '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'
    + `</w:tblPr><w:tblGrid><w:gridCol w:w="${PW}"/></w:tblGrid>`
    + `<w:tr><w:trPr><w:trHeight w:val="${COVER_H}" w:hRule="atLeast"/><w:cantSplit/></w:trPr>`
    + `<w:tc><w:tcPr><w:tcW w:w="${PW}" w:type="dxa"/>`
    + `<w:shd w:val="clear" w:color="auto" w:fill="${COVER_BG}"/>`
    + `<w:vAlign w:val="top"/></w:tcPr>${inner}</w:tc></w:tr></w:tbl>`;
}

/* 有封面图时的正式封面：深墨整页 + 金线 + 标题 + 1~3 张实拍图。
 *
 * 为什么不是「把上传的图原样铺满整页」：访客传的是公司实景/产品图，不是排好的封面。
 * 原样铺满会得到一张没有公司名、没有标题的照片页，客户拿到手不知道这是什么；
 * 三张图也只用到一张。这里按「上排两张 + 下方宽幅主图」摆进版面，标题压在图片上方。
 *
 * 单位说明：本函数内部一律用 twips（1pt = 20twips），与 coverBrandXml 的 pt 口径不同，
 * 因为图片尺寸和行高都要精确相加，统一到一个单位不容易错。
 */
function coverGalleryXml(items, { company, series, versionLabel }) {
  const crun = (text, pt, color, { bold = false, sp = 0 } = {}) => {
    const sz = Math.round(pt * 2);
    let r = `<w:r><w:rPr><w:rFonts w:ascii="${FONT_ASCII}" w:hAnsi="${FONT_ASCII}" w:eastAsia="${FONT}"/>`;
    if (bold) r += "<w:b/><w:bCs/>";
    r += `<w:color w:val="${color}"/>`;
    if (sp) r += `<w:spacing w:val="${Math.round(sp * 20)}"/>`;
    r += `<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/>`;
    r += `</w:rPr><w:t xml:space="preserve">${esc(text)}</w:t></w:r>`;
    return r;
  };
  const cpara = (inner, { before = 0, line = null, ruleInd = 0, ruleSz = 0 } = {}) => {
    let p = "<w:pPr>";
    if (ruleSz) p += `<w:pBdr><w:bottom w:val="single" w:sz="${ruleSz}" w:space="4" w:color="${GOLD}"/></w:pBdr>`;
    p += `<w:spacing w:before="${before}" w:after="0"`;
    p += line ? ` w:line="${line}" w:lineRule="exact"/>` : "/>";
    if (ruleInd) p += `<w:ind w:left="${ruleInd}" w:right="${ruleInd}"/>`;
    p += '<w:jc w:val="center"/></w:pPr>';
    return `<w:p>${p}${inner}</w:p>`;
  };
  // 长公司名自动缩字号：封面主标题折成两行就废了
  const fitPt = (text, size, maxPt) => {
    const width = (pt) => [...text].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e80 ? pt : pt * 0.55), 0);
    let pt = size;
    while (pt > 14 && width(pt) > maxPt) pt -= 1;
    return pt;
  };
  const ratioOf = (item) => item.info.width / item.info.height;
  const fitWidth = (item, maxW, maxH) => {
    const r = ratioOf(item);
    let w = maxW;
    let h = Math.round(w / r);
    if (h > maxH) { h = maxH; w = Math.round(h * r); }
    return { w, h };
  };

  const SIDE = 1120;                 // 左右留白
  const innerW = PW - SIDE * 2;      // 9666
  const name = company || "研究报告";
  const tpt = fitPt(name, 26, 420);

  const parts = [];
  let used = 0;
  const push = (xml, height) => { parts.push(xml); used += height; };

  push(cpara(crun(`深度研究报告  ·  ${series || "经典狠值系列"}`, 10.5, GOLD, { sp: 3.8 }), { before: 340, line: 400 }), 740);
  push(cpara("", { before: 0, line: 300, ruleInd: 2680, ruleSz: 8 }), 300);
  push(cpara(crun(name, tpt, COVER_INK, { bold: true, sp: 1.2 }), { before: 420, line: Math.round(tpt * 1.24 * 20) }), 420 + Math.round(tpt * 1.24 * 20));
  push(cpara(
    crun("“确定性狠值”", 15, GOLD, { bold: true, sp: 1.0 }) + crun(" 深度研究报告", 15, COVER_INK, { bold: true, sp: 1.0 }),
    { before: 140, line: 440 }
  ), 580);
  if (versionLabel) push(cpara(crun(versionLabel, 10.5, COVER_MUTED, { sp: 2.4 }), { before: 120, line: 340 }), 460);

  const GAP = 240;
  const others = items.slice(0, -1);
  const mainItem = items[items.length - 1];

  // 上排两张并排：同一行取同一高度，宽度按各自比例算，图不会被拉扁
  let topRowH = 0;
  let topRowRuns = "";
  if (others.length === 1) {
    // 只有两张图：副图摆在主图上方居中、宽度六成，不至于空出半页
    const size = fitWidth(others[0], Math.round(innerW * 0.62), 2200);
    topRowH = size.h;
    topRowRuns = drawingXml("rIdCover1", size.w, size.h, 1, "cover1");
  } else if (others.length >= 2) {
    const each = Math.floor((innerW - GAP) / 2);
    const h = Math.min(2600, ...others.slice(0, 2).map(item => Math.round(each / ratioOf(item))));
    topRowH = h;
    topRowRuns = others.slice(0, 2).map((item, i) => {
      const w = Math.min(each, Math.round(h * ratioOf(item)));
      return (i ? `<w:r><w:rPr><w:sz w:val="2"/></w:rPr><w:t xml:space="preserve">${"　"}</w:t></w:r>` : "")
        + drawingXml(`rIdCover${i + 1}`, w, h, i + 1, `cover${i + 1}`);
    }).join("");
  }

  // 主图先按「占满版心宽、高度不超过 6200」定尺寸，再拿剩余空间去分配上下留白：
  // 全塞成图片会把封面挤满，全留在底部又会头重脚轻。
  // 图片段落行高必须显式 exact（图片高 + 6 twips 余量）：继承正文 1.35 倍行距时
  // 图片行会被放大 1.35 倍，封面整体超高、末行溢出到第 2 页（整页深蓝大空白）。
  const PRE_MIN = 520;                 // 标题块与图片之间的最小间距
  const FOOTER_H = 300 + 560 + 440;    // 分隔线 + 主体行 + 系列行的固定高度
  const GAPFOOT_MIN = 120;             // 主图与分隔线之间的最小间距

  let cap = COVER_H - used - PRE_MIN - GAPFOOT_MIN - FOOTER_H
    - (topRowH ? topRowH + 2 * GAP : 0);
  if (cap < 900 && topRowH) {          // 极端竖图：先压上排副图保主图
    topRowH = Math.max(600, topRowH + cap - 900);
    cap = COVER_H - used - PRE_MIN - GAPFOOT_MIN - FOOTER_H - (topRowH + 2 * GAP);
  }
  const mainSize = fitWidth(mainItem, innerW, Math.min(6200, Math.max(cap, 600)));

  // 剩余白按 32% 垫在标题与图片之间，其余留在页脚上方
  const leftover = Math.max(0, COVER_H - used - (topRowH + 6) - (mainSize.h + 6)
    - (topRowH ? 2 * GAP : 0) - FOOTER_H - GAPFOOT_MIN - PRE_MIN);
  const preGap = PRE_MIN + Math.round(leftover * 0.32);

  if (topRowH) push(cpara(topRowRuns, { before: preGap, line: topRowH + 6 }), preGap + topRowH + 6);
  push(cpara(
    drawingXml(`rIdCover${items.length}`, mainSize.w, mainSize.h, items.length, `cover${items.length}`),
    { before: topRowH ? GAP : preGap, line: mainSize.h + 6 }
  ), (topRowH ? GAP : preGap) + mainSize.h + 6);

  const gapFoot = Math.max(GAPFOOT_MIN, COVER_H - used - FOOTER_H);
  push(cpara("", { before: gapFoot, line: 300, ruleInd: 2980, ruleSz: 8 }), gapFoot + 300);
  push(cpara(crun("研究主体：梦工场投资研究组　·　2026 年 11 月", 10, COVER_MUTED, { sp: 1.4 }), { before: 220, line: 340 }), 560);
  push(cpara(crun([series || "经典狠值系列", versionLabel].filter(Boolean).join("  ·  "), 9.5, GOLD, { sp: 2.0 }), { before: 120, line: 320 }), 440);

  const none = ["top", "left", "bottom", "right", "insideH", "insideV"]
    .map((s) => `<w:${s} w:val="none" w:sz="0" w:space="0" w:color="auto"/>`).join("");
  return "<w:tbl><w:tblPr>"
    + `<w:tblW w:w="${PW}" w:type="dxa"/><w:tblLayout w:type="fixed"/>`
    + `<w:tblBorders>${none}</w:tblBorders>`
    + '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="0" w:type="dxa"/>'
    + '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'
    + `</w:tblPr><w:tblGrid><w:gridCol w:w="${PW}"/></w:tblGrid>`
    + `<w:tr><w:trPr><w:trHeight w:val="${COVER_H}" w:hRule="atLeast"/><w:cantSplit/></w:trPr>`
    + `<w:tc><w:tcPr><w:tcW w:w="${PW}" w:type="dxa"/>`
    + `<w:shd w:val="clear" w:color="auto" w:fill="${COVER_BG}"/>`
    + `<w:vAlign w:val="top"/></w:tcPr>${parts.join("")}</w:tc></w:tr></w:tbl>`;
}

/* ───────────── 主函数 ───────────── */
export function renderReportDocx({
  markdown = "",
  frontMarkdown = "",
  company = "",
  series = "经典狠值系列",
  versionLabel = "",
  coverImagePath = "",
  coverImages = [],
  tocMaxLevel = 3,
  frontSize = 10.5,
  frontLeading = 1.25,
  frontAfter = 5,
} = {}) {
  const listIds = { bullet: 1, decimal: 2 };
  const bodyBlocks = parseBlocks(markdown);
  const frontBlocks = frontMarkdown ? parseBlocks(frontMarkdown) : [];
  const olRuns = countOlRuns(bodyBlocks);

  // 封面图 1~3 张。单张且接近 A4 竖版比例时，视为「访客已经排好的整页封面」，原样铺满；
  // 其余情况一律交给 coverGalleryXml 排成「标题 + 上排两张 + 下方宽幅主图」。
  const cover = [];
  const pushCover = (buffer) => {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return;
    const info = imageInfo(buffer);
    if (!info) return;                       // 认不出的格式不猜，退回品牌封面
    cover.push({ buffer, info, ext: info.type === "png" ? "png" : "jpeg" });
  };
  if (Array.isArray(coverImages)) coverImages.forEach(item => pushCover(item?.data ?? item));
  if (!cover.length && coverImagePath) {
    try {
      pushCover(readFileSync(coverImagePath));
    } catch {
      /* 文件不在了就当访客没传封面图，不阻断排版 */
    }
  }
  const coverItems = cover.slice(0, 3);
  const presetCover = coverItems.length === 1
    && Math.abs(coverItems[0].info.width / coverItems[0].info.height - 0.707) < 0.08;

  const sectionProps = (extra = "", pgnum = false, footerRel = "") => {
    let s = "<w:sectPr>";
    if (footerRel) s += `<w:footerReference w:type="default" r:id="${footerRel}"/>`;
    s += `<w:pgSz w:w="${PW}" w:h="${PH}"/>`;
    const mar = pgnum || extra === "cover"
      ? `<w:pgMar w:top="${extra === "cover" ? 0 : MTB}" w:right="${extra === "cover" ? 0 : MLR}" `
        + `w:bottom="${extra === "cover" ? 0 : MTB}" w:left="${extra === "cover" ? 0 : MLR}" `
        + `w:header="${HDR_DIST}" w:footer="${FTR_DIST}" w:gutter="0"/>`
      : `<w:pgMar w:top="${MTB}" w:right="${MLR}" w:bottom="${MTB}" w:left="${MLR}" `
        + `w:header="${HDR_DIST}" w:footer="${FTR_DIST}" w:gutter="0"/>`;
    s += mar;
    if (pgnum) s += '<w:pgNumType w:start="1" w:fmt="decimal"/>';
    return s + "</w:sectPr>";
  };

  // 分段：封面 / 报告说明 / 目录 / 正文
  const parts = [];
  // 分节符段落压成 1pt（20 twips）：它跟在满页封面表格之后，用 Normal 默认行高（约 444 twips）
  // 会被顶到下一页，凭空多出一页空白。
  const sectBreak = (extra = "", pgnum = false) =>
    `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/>`
    + `<w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>${sectionProps(extra, pgnum)}</w:pPr></w:p>`;
  parts.push(
    !coverItems.length ? coverBrandXml(company, series, versionLabel)
      : presetCover ? coverImageXml("rIdCover")
        : coverGalleryXml(coverItems, { company, series, versionLabel })
  );
  parts.push(sectBreak("cover"));

  if (frontBlocks.length) {
    parts.push(blocksToXml(frontBlocks, { listNumIds: { bullet: 0, decimal: 0 }, front: { size: frontSize, leading: frontLeading, after: frontAfter } }));
    parts.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>${sectionProps()}</w:pPr></w:p>`);
  }

  parts.push(para(
    `<w:r><w:rPr><w:rFonts w:ascii="${FONT_ASCII}" w:hAnsi="${FONT_ASCII}" w:eastAsia="${FONT}"/><w:b/>`
    + `<w:color w:val="${NAVY}"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr><w:t>目  录</w:t></w:r>`,
    `<w:keepNext/><w:pBdr><w:bottom w:val="single" w:sz="8" w:space="4" w:color="${GOLD}"/></w:pBdr>`
    + `<w:jc w:val="center"/>${spacing({ before: 4, after: 14, line: 240 })}`,
  ));
  parts.push(tocXml(tocMaxLevel));
  parts.push(`<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="20" w:lineRule="exact"/><w:rPr><w:sz w:val="2"/><w:szCs w:val="2"/></w:rPr>${sectionProps()}</w:pPr></w:p>`);

  parts.push(blocksToXml(bodyBlocks, { listNumIds: listIds }));
  parts.push(sectionProps("", true, "rIdFooter"));

  const documentXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
    + ' xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
    + ' xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing">'
    + "<w:body>" + parts.join("") + "</w:body></w:document>";

  const rels = [
    '<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
    '<Relationship Id="rIdSettings" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings" Target="settings.xml"/>',
    '<Relationship Id="rIdFooter" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/>',
  ];
  coverItems.forEach((item, index) => {
    const id = presetCover ? "rIdCover" : `rIdCover${index + 1}`;
    rels.push(`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/cover${index + 1}.${item.ext}"/>`);
  });
  const documentRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + rels.join("") + "</Relationships>";

  const contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
    + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
    + '<Default Extension="xml" ContentType="application/xml"/>'
    + (coverItems.some(item => item.ext === "png") ? '<Default Extension="png" ContentType="image/png"/>' : "")
    + (coverItems.some(item => item.ext === "jpeg") ? '<Default Extension="jpeg" ContentType="image/jpeg"/>' : "")
    + '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
    + '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>'
    + '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>'
    + '<Override PartName="/word/settings.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml"/>'
    + '<Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/>'
    + "</Types>";

  const rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
    + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
    + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>'
    + "</Relationships>";

  const entries = [
    { name: "[Content_Types].xml", data: contentTypes },
    { name: "_rels/.rels", data: rootRels },
    { name: "word/document.xml", data: documentXml },
    { name: "word/_rels/document.xml.rels", data: documentRels },
    { name: "word/styles.xml", data: stylesXml() },
    { name: "word/numbering.xml", data: numberingXml(olRuns) },
    { name: "word/settings.xml", data: settingsXml() },
    { name: "word/footer1.xml", data: footerXml() },
  ];
  coverItems.forEach((item, index) => {
    entries.push({ name: `word/media/cover${index + 1}.${item.ext}`, data: item.buffer });
  });

  return zipStore(entries);
}

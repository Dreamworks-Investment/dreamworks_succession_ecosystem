/* 字体对比工具（本地用，不进发布包）
 *
 * 用同一段样例正文把多款字体各排一份 PDF，再截取同一区域拼成对比图，
 * 一眼看出字形风格差异。用于选字体，不参与线上链路。
 *
 * 用法：node tools/font-compare.mjs
 * 产出：fonts/_compare.png
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { join } from "node:path";

const HERE = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const { createCanvas, loadImage } = require("@napi-rs/canvas");
const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
const { renderReportPdf } = await import("../report-pdf.js");

const SAMPLE = [
  "# 第一章：结论与狠值度摘要",
  "",
  "**判读约定：** 本报告的研究对象是深圳东劲新能源科技有限公司——一家注册资本1,000万元、实缴400万元的非上市微型有限责任公司。它没有挂牌价格、没有成交记录、没有卖方覆盖，主体层面也没有任何经审计的财务数据。",
  "",
  "**三档标记：** 表格中的「待核」指该字段没有可核验的公开来源，或需在尽调阶段向公司、客户、供应商取得原始凭证——它既不代表零，也不代表负数。",
  "",
  "## 一、核心研究逻辑",
  "",
  "东劲新能源所处的储能赛道景气度很高——2026年全球储能电池出货预计936GWh，同比增长70%——但主体自身可核验的事实几乎全部为负面或空白。",
  "",
  "| 指标 | 数值 | 备注 |",
  "| --- | --- | --- |",
  "| 全球储能出货 | 936GWh | 2026年预测 |",
  "| 主体营收 | 1.2亿元 | 待核 |",
].join("\n");

const FONTS = [
  { label: "华文楷体（专家包基准，不可分发）", path: "C:/Windows/Fonts/STKAITI.TTF" },
  { label: "霞鹜文楷 LXGW WenKai（当前）", path: join(HERE, "fonts/LXGWWenKai-Regular.ttf") },
  { label: "霞鹜文楷 GB（GB18030 字形）", path: join(HERE, "fonts/_cmp_wenkai-gb.ttf") },
  { label: "思源宋体（衬线对照）", path: "C:/Windows/Fonts/NotoSerifSC-VF.ttf" },
];

const SCALE = 1.35;
const CROP_TOP = 40;
const CROP_H = 560;

async function renderPage(fontPath) {
  const buf = await renderReportPdf({
    markdown: SAMPLE,
    company: "字体对比",
    versionLabel: "非上市 · 详细版",
    fontPath,
  });
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: false }).promise;
  // 封面(1) + 目录(1) → 正文第 1 页 = 第 3 页
  const page = await doc.getPage(3);
  const viewport = page.getViewport({ scale: SCALE });
  const canvas = createCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, viewport.width, viewport.height);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  return canvas;
}

const cells = [];
for (const f of FONTS) {
  if (!existsSync(f.path)) {
    console.log("跳过（缺文件）:", f.label);
    continue;
  }
  const t0 = Date.now();
  const canvas = await renderPage(f.path);
  console.log("已排版:", f.label, Date.now() - t0 + "ms");
  cells.push({ label: f.label, canvas });
}
if (!cells.length) throw new Error("没有可用字体");

const colW = cells[0].canvas.width;
const labelH = 46;
const sheet = createCanvas(colW * cells.length + 24 * (cells.length + 1), CROP_H + labelH + 48);
const ctx = sheet.getContext("2d");
ctx.fillStyle = "#eef1f5";
ctx.fillRect(0, 0, sheet.width, sheet.height);
cells.forEach((cell, i) => {
  const x = 24 + i * (colW + 24);
  ctx.fillStyle = "#0d2b48";
  ctx.font = "bold 22px sans-serif";
  ctx.fillText(cell.label, x, 32);
  ctx.drawImage(cell.canvas, 0, CROP_TOP, colW, CROP_H, x, labelH, colW, CROP_H);
  ctx.strokeStyle = "#c8d0da";
  ctx.lineWidth = 2;
  ctx.strokeRect(x, labelH, colW, CROP_H);
});
const out = join(HERE, "fonts/_compare.png");
writeFileSync(out, sheet.toBuffer("image/png"));
console.log("对比图:", out, `${sheet.width}x${sheet.height}`);

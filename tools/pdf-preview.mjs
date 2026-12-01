import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const [, , pdfPath, outDir, ...pageList] = process.argv;
mkdirSync(outDir, { recursive: true });
const data = new Uint8Array(readFileSync(pdfPath));
const doc = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
const pages = pageList.length ? pageList.map(Number) : [1, 2, 3];
for (const n of pages) {
  if (n > doc.numPages) continue;
  const page = await doc.getPage(n);
  const viewport = page.getViewport({ scale: 1.6 });
  const canvas = createCanvas(viewport.width, viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, viewport.width, viewport.height);
  await page.render({ canvasContext: ctx, viewport, canvas }).promise;
  const out = `${outDir}/p${n}.png`;
  writeFileSync(out, canvas.toBuffer('image/png'));
  console.log('rendered', out, Math.round(viewport.width) + 'x' + Math.round(viewport.height));
}
console.log('total pages:', doc.numPages);

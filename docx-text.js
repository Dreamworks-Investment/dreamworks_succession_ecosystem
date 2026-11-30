/**
 * docx 正文提取（零依赖）。
 *
 * 为什么需要：上传通道对内联内容有阈值——文本文件超过 160KB 截断、二进制超过 2MB
 * 只写一句「请从工作区路径读取」。但云端运行时是独立沙箱，看不到官网服务器上的文件，
 * 所以一份 4.6MB 的研报 docx 传上去，专家其实一个字都拿不到。
 *
 * docx 本质是 zip + XML，用 Node 自带的 zlib 就能解开，把正文提成 Markdown，
 * 体积通常只有原文件的三四十分之一（4.6MB → 100KB 上下），可以完整内联进提示词。
 *
 * 支持：段落、标题样式、中文「第X章」标题识别、表格转 Markdown、换行/制表符。
 * 不支持：图片（标记为占位）、文本框、旧版 .doc、PDF。
 */

import { inflateRawSync } from "node:zlib";

/* ---------------- 最小 ZIP 读取 ---------------- */

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function findEndOfCentralDirectory(buffer) {
  const maxComment = 0xffff;
  const start = Math.max(0, buffer.length - maxComment - 22);
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset;
  }
  return -1;
}

/**
 * 读出 zip 里的所有条目，返回 name → 解压后的 Buffer。
 * 只支持 store(0) 与 deflate(8)，这两种覆盖了 docx 的全部情况。
 */
export function readZipEntries(buffer) {
  const eocd = findEndOfCentralDirectory(buffer);
  if (eocd < 0) throw new Error("不是有效的 zip/docx：找不到中央目录");

  const totalEntries = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  const entries = new Map();

  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > buffer.length) break;
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) break;

    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString("utf8", cursor + 46, cursor + 46 + nameLength);

    cursor += 46 + nameLength + extraLength + commentLength;

    if (localOffset + 30 > buffer.length) continue;
    if (buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) continue;

    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + compressedSize;
    if (dataStart > buffer.length) continue;

    const raw = buffer.subarray(dataStart, Math.min(dataEnd, buffer.length));
    let content;
    if (method === 0) {
      content = Buffer.from(raw);
    } else if (method === 8) {
      try {
        content = inflateRawSync(raw);
      } catch {
        continue;
      }
    } else {
      continue;
    }
    entries.set(name, content);
  }

  return entries;
}

/* ---------------- XML 小工具 ---------------- */

function decodeXmlEntities(text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&amp;/g, "&");
}

/** 从一个 <w:p> 片段里抽出纯文本，处理换行与制表符。 */
function paragraphText(fragment) {
  let text = "";
  const tokenRe = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(br|cr)\s*\/>|<w:tab\s*\/>|<w:drawing\b/g;
  let match;
  while ((match = tokenRe.exec(fragment)) !== null) {
    if (match[1] !== undefined) text += decodeXmlEntities(match[1]);
    else if (match[2]) text += "\n";
    else if (match[0].startsWith("<w:tab")) text += "\t";
    else text += "[图片]";
  }
  return text.replace(/\u00a0/g, " ").trim();
}

/** 判断段落的标题层级（1–6），非标题返回 0。 */
function headingLevel(fragment) {
  // 显式大纲级别最可靠
  const outline = fragment.match(/<w:outlineLvl\s+w:val="(\d)"/);
  if (outline) {
    const level = Number(outline[1]) + 1;
    if (level >= 1 && level <= 6) return level;
  }
  const style = fragment.match(/<w:pStyle\s+w:val="([^"]+)"/);
  if (style) {
    const value = style[1];
    // Heading1 / heading 1 / 标题 1 / 1
    const heading = value.match(/^(?:Heading|heading|标题)\s*(\d)$/) || value.match(/^(\d)$/);
    if (heading) {
      const level = Number(heading[1]);
      if (level >= 1 && level <= 6) return level;
    }
  }
  return 0;
}

/** 表格转 Markdown。空单元格保留空位，保证列数不串。 */
function tableToMarkdown(fragment) {
  const rows = [];
  const rowRe = /<w:tr\b[\s\S]*?<\/w:tr>/g;
  let rowMatch;
  while ((rowMatch = rowRe.exec(fragment)) !== null) {
    const cells = [];
    const cellRe = /<w:tc>([\s\S]*?)<\/w:tc>/g;
    let cellMatch;
    while ((cellMatch = cellRe.exec(rowMatch[0])) !== null) {
      const inner = cellMatch[1];
      const paragraphs = [];
      const pRe = /<w:p\b[\s\S]*?<\/w:p>/g;
      let pMatch;
      while ((pMatch = pRe.exec(inner)) !== null) {
        const value = paragraphText(pMatch[0]);
        if (value) paragraphs.push(value.replace(/\n/g, " "));
      }
      cells.push(paragraphs.join(" ").replace(/\|/g, "／"));
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return "";

  const width = Math.max(...rows.map(row => row.length));
  const pad = row => {
    const copy = row.slice();
    while (copy.length < width) copy.push("");
    return copy;
  };
  const lines = [];
  lines.push(`| ${pad(rows[0]).join(" | ")} |`);
  lines.push(`| ${new Array(width).fill("---").join(" | ")} |`);
  for (let index = 1; index < rows.length; index += 1) {
    lines.push(`| ${pad(rows[index]).join(" | ")} |`);
  }
  return lines.join("\n");
}

/* ---------------- 正文提取 ---------------- */

/**
 * 把 docx 的 word/document.xml 转成 Markdown 正文。
 * 段落与表格按出现顺序输出；表格先处理成占位符，避免 <w:p> 匹配进单元格。
 */
export function documentXmlToMarkdown(xml) {
  const bodyMatch = xml.match(/<w:body>([\s\S]*)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1] : xml;

  const tables = [];
  const withoutTables = body.replace(/<w:tbl>[\s\S]*?<\/w:tbl>/g, whole => {
    const markdown = tableToMarkdown(whole);
    tables.push(markdown);
    return `\u0000TABLE${tables.length - 1}\u0000`;
  });

  const blocks = [];
  const blockRe = /<w:p\b[\s\S]*?<\/w:p>|\u0000TABLE(\d+)\u0000/g;
  let match;
  while ((match = blockRe.exec(withoutTables)) !== null) {
    if (match[1] !== undefined) {
      const markdown = tables[Number(match[1])];
      if (markdown) blocks.push(markdown);
      continue;
    }
    const fragment = match[0];
    const text = paragraphText(fragment);
    if (!text) continue;

    const level = headingLevel(fragment);
    if (level > 0) {
      blocks.push(`${"#".repeat(level)} ${text}`);
      continue;
    }
    // 很多研报用自定义样式，但标题文字固定是「第X章」。短句且以此开头就当一级标题。
    if (/^第[一二三四五六七八九十百\d]+[章节]/.test(text) && text.length <= 40) {
      blocks.push(`# ${text}`);
      continue;
    }
    blocks.push(text);
  }

  return blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * 对外入口：传入 docx 的 Buffer，返回纯文本正文。
 * @returns {{ text: string, bytes: number, truncated: boolean }}
 */
export function extractDocxText(buffer, options = {}) {
  const maxBytes = Number(options.maxBytes) || 0;
  const entries = readZipEntries(buffer);
  const documentEntry = entries.get("word/document.xml");
  if (!documentEntry) throw new Error("docx 内缺少 word/document.xml");

  let text = documentXmlToMarkdown(documentEntry.toString("utf8"));
  let truncated = false;
  if (maxBytes > 0 && Buffer.byteLength(text) > maxBytes) {
    // 按字节截断时不能切坏多字节字符，用 Buffer 截再解码会出替换符，这里按字符回退
    let cut = text.length;
    while (cut > 0 && Buffer.byteLength(text.slice(0, cut)) > maxBytes) cut -= 200;
    text = `${text.slice(0, Math.max(0, cut))}\n\n[正文过长，已截断]`;
    truncated = true;
  }
  return { text, bytes: Buffer.byteLength(text), truncated };
}

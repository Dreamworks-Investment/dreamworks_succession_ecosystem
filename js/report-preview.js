/**
 * 报告预览渲染器（浏览器侧，不依赖任何库）。
 *
 * 为什么不用现成的导出 HTML：导出的 HTML 是为了「另存为文件」写的，把正文
 * 全部 escape 成段落，表格和加粗都丢了。预览要给人读，得把标题层级、表格、
 * 加粗都还原出来——所以单独写一份只服务于屏幕阅读的渲染。
 *
 * 只处理我们这套报告真正会出现的语法：
 *   # 第X章 / 第X章 / 一、 / （一） / 1.1   → 各级标题
 *   | a | b | 的管道表格（含分隔行）        → table
 *   - 项目 / 1. 项目                        → 列表
 *   **加粗**                                → strong
 *   其余按段落，保留作者自己的换行
 */
(function (global) {
  'use strict';

  const CJK_OR_WORD = /[\u3400-\u9fff]/;

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // 先转义再还原 **加粗**，顺序不能反，否则 <script> 会被当成标签留下
  function inline(text) {
    let html = escapeHtml(text);
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');
    return html;
  }

  function headingLevel(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return 0;
    const hashes = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (hashes) return hashes[1].length;
    if (/^第[一二三四五六七八九十百零\d]+[章篇]/.test(trimmed) && trimmed.length <= 40) return 2;
    if (/^[一二三四五六七八九十]+、/.test(trimmed) && trimmed.length <= 40) return 3;
    if (/^（[一二三四五六七八九十]+）/.test(trimmed) && trimmed.length <= 40) return 4;
    return 0;
  }

  function headingText(line) {
    return String(line || '').trim().replace(/^#{1,6}\s+/, '');
  }

  function isTableLine(line) {
    const trimmed = String(line || '').trim();
    return trimmed.length > 1 && trimmed.startsWith('|') && trimmed.endsWith('|');
  }

  function isTableSeparator(line) {
    return /^\|(\s*:?-{2,}:?\s*\|)+$/.test(String(line || '').trim().replace(/\s+/g, ''));
  }

  function splitRow(line) {
    return String(line || '')
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map(cell => cell.trim());
  }

  function isListLine(line) {
    const trimmed = String(line || '').trim();
    return /^[-*•·]\s+/.test(trimmed) || /^\d+[.、．]\s*/.test(trimmed);
  }

  function isRule(line) {
    return /^([-—–_*]\s*){3,}$/.test(String(line || '').trim());
  }

  /** 把 markdown 切成块，便于渲染也算方便做单测。 */
  function parseBlocks(markdown) {
    const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
    const blocks = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) { i += 1; continue; }

      // 代码围栏：里面的内容原样当段文本，不当语法
      if (/^```/.test(trimmed)) {
        i += 1;
        const buffer = [];
        while (i < lines.length && !/^```/.test(lines[i].trim())) {
          buffer.push(lines[i]);
          i += 1;
        }
        i += 1;
        if (buffer.length) blocks.push({ type: 'pre', text: buffer.join('\n') });
        continue;
      }

      if (isTableLine(trimmed) && isTableSeparator(lines[i + 1] || '')) {
        const head = splitRow(trimmed);
        i += 2;
        const rows = [];
        while (i < lines.length && isTableLine(lines[i])) {
          rows.push(splitRow(lines[i]));
          i += 1;
        }
        blocks.push({ type: 'table', head, rows });
        continue;
      }

      const level = headingLevel(trimmed);
      if (level) {
        blocks.push({ type: 'heading', level, text: headingText(trimmed) });
        i += 1;
        continue;
      }

      if (isRule(trimmed)) {
        blocks.push({ type: 'rule' });
        i += 1;
        continue;
      }

      if (isListLine(trimmed)) {
        const items = [];
        while (i < lines.length && isListLine(lines[i])) {
          items.push(String(lines[i]).trim().replace(/^[-*•·]\s+/, '').replace(/^\d+[.、．]\s*/, ''));
          i += 1;
        }
        blocks.push({ type: 'list', items });
        continue;
      }

      const buffer = [];
      while (i < lines.length) {
        const current = lines[i];
        if (!current.trim()) break;
        if (headingLevel(current) || isTableLine(current) || isListLine(current) || /^```/.test(current.trim())) break;
        buffer.push(current.trim());
        i += 1;
      }
      if (buffer.length) blocks.push({ type: 'paragraph', lines: buffer });
    }
    return blocks;
  }

  function renderTable(block) {
    const head = '<tr>' + block.head.map(cell => `<th>${inline(cell)}</th>`).join('') + '</tr>';
    const body = block.rows
      .map(row => '<tr>' + row.map(cell => `<td>${inline(cell)}</td>`).join('') + '</tr>')
      .join('');
    return `<div class="rp-table-wrap"><table class="rp-table"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  }

  /** markdown → 可读 HTML。纯函数，不含状态，方便单测。 */
  function toHTML(markdown) {
    const blocks = parseBlocks(markdown);
    return blocks.map(block => {
      if (block.type === 'heading') {
        const tag = `h${Math.min(Math.max(block.level, 1), 6)}`;
        return `<${tag} class="rp-h rp-h${block.level}">${inline(block.text)}</${tag}>`;
      }
      if (block.type === 'table') return renderTable(block);
      if (block.type === 'list') {
        return `<ul class="rp-list">${block.items.map(item => `<li>${inline(item)}</li>`).join('')}</ul>`;
      }
      if (block.type === 'pre') return `<pre class="rp-pre">${escapeHtml(block.text)}</pre>`;
      if (block.type === 'rule') return '<hr class="rp-rule">';
      return `<p class="rp-p">${block.lines.map(line => inline(line)).join('<br>')}</p>`;
    }).join('\n');
  }

  function countChars(markdown) {
    return String(markdown || '').replace(/\s+/g, '').length;
  }

  function countTables(markdown) {
    return parseBlocks(markdown).filter(block => block.type === 'table').length;
  }

  function chapterCount(markdown) {
    return parseBlocks(markdown).filter(block => block.type === 'heading' && block.level <= 2).length;
  }

  const api = { parseBlocks, toHTML, countChars, countTables, chapterCount };
  global.MGCReportPreview = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);

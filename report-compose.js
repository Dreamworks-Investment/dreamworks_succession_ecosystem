/**
 * 分章生成的核心逻辑（纯函数，不碰网络、不碰磁盘）。
 *
 * 为什么要分章：云端一次 session/prompt 的硬超时是 180 秒（workbuddy-agent.js:459），
 * 详细版八九十页根本写不完。切成若干批、每批一次调用，才能让每章都写扎实。
 *
 * 分章不是套固定六章：专家包 content-rewrite-rules.md 明确要求「标题层级保持不变」，
 * 也就是沿用底稿自己的章节结构。所以先让模型报出底稿的一级章节，再按章节分批。
 */

const CN_DIGITS = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];

/** 阿拉伯数字转中文小写，够用到 99 章。 */
export function toChineseNumber(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return String(value);
  if (n < 10) return CN_DIGITS[n];
  if (n === 10) return "十";
  if (n < 20) return `十${CN_DIGITS[n - 10]}`;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${CN_DIGITS[tens]}十${ones ? CN_DIGITS[ones] : ""}`;
}

/** 中文数字转阿拉伯数字，用来识别底稿里已有的「第十二章」。 */
export function fromChineseNumber(text) {
  const raw = String(text || "").replace(/[第章\s]/g, "");
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  const map = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (!raw.includes("十")) return map[raw] ?? 0;
  const [head, tail] = raw.split("十");
  const tens = head ? (map[head] ?? 0) : 1;
  const ones = tail ? (map[tail] ?? 0) : 0;
  return tens * 10 + ones;
}

/** 目录探测那一轮的指令。要求只回目录，不要正文，省时间。 */
export function buildOutlineInstruction() {
  return [
    "先不要改写正文。这一轮只做一件事：把底稿的一级章节结构报给我。",
    "",
    "输出格式（严格照此，不要多余说明、不要正文、不要代码块）：",
    "第一章：<沿用底稿原标题，一字不改>",
    "第二章：<…>",
    "…",
    "篇幅：<按底稿估个总页数，只写数字>",
    "",
    "规则：",
    "1. 只列一级章节（「第X章」这一层），二级三级不要列。",
    "2. 标题必须与底稿完全一致，不要改写、不要合并、不要新增。",
    "3. 底稿若用「一、二、三」或纯数字编号充当一级章节，也照它的原样写，不要替我改成「第X章」。",
    "4. 附录不要列进章节。"
  ].join("\n");
}

/**
 * 解析目录回复。返回按底稿原顺序的章节数组；解析不出来时返回空数组，由调用方兜底。
 * @returns {{ chapters: Array<{title: string, original: string, order: number}>, pages: number }}
 */
export function parseOutline(raw) {
  const text = String(raw || "").replace(/\r/g, "");
  const chapters = [];
  let pages = 0;

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    // 模型常写成「篇幅：约30页」或者后面还跟一段括注，宽容取第一个数字即可
    const pageMatch = trimmed.match(/^篇幅[：:]?\s*[^\d]{0,8}?(\d+)/);
    if (pageMatch) {
      pages = Number(pageMatch[1]);
      continue;
    }

    // 第一章：xxx / 第十二章 xxx / ## 第三章：xxx
    const cn = trimmed.match(/^#{0,4}\s*第([一二三四五六七八九十百\d]+)章[：:\s]*(.+)$/);
    if (cn) {
      const title = cn[2].trim().replace(/^[：:]\s*/, "");
      if (!title) continue;
      chapters.push({ original: trimmed.replace(/^#+\s*/, ""), title, order: fromChineseNumber(cn[1]) || chapters.length + 1 });
      continue;
    }

    // 一、xxx（底稿用中文序号当一级章节）
    const cnIndex = trimmed.match(/^#{0,4}\s*([一二三四五六七八九十]+)、\s*(.+)$/);
    if (cnIndex) {
      const title = cnIndex[2].trim();
      if (!title) continue;
      chapters.push({ original: trimmed.replace(/^#+\s*/, ""), title, order: fromChineseNumber(cnIndex[1]) || chapters.length + 1 });
      continue;
    }

    // 1. xxx / 1 xxx（纯数字编号）
    const numIndex = trimmed.match(/^#{0,4}\s*(\d{1,2})[.、]\s*(.+)$/);
    if (numIndex) {
      const title = numIndex[2].trim();
      if (!title) continue;
      chapters.push({ original: trimmed.replace(/^#+\s*/, ""), title, order: Number(numIndex[1]) });
      continue;
    }

    // 退路：Markdown 一级标题
    const hash = trimmed.match(/^#\s+(.+)$/);
    if (hash) {
      chapters.push({ original: trimmed, title: hash[1].trim(), order: chapters.length + 1 });
    }
  }

  // 去掉解析过程中可能混进来的重复标题
  const seen = new Set();
  const unique = chapters.filter(item => {
    const key = item.title.replace(/\s/g, "");
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  return { chapters: unique.map((item, index) => ({ ...item, order: index + 1 })), pages };
}

/**
 * 把章节切成若干批。批数越多越稳（每批越短，越不容易撞 180 秒），
 * 但总耗时越长，所以设上限。
 * @param {Array} chapters
 * @param {{ maxBatches?: number, minChaptersPerBatch?: number }} options
 */
export function planBatches(chapters, options = {}) {
  const list = Array.isArray(chapters) ? chapters.filter(item => item && item.title) : [];
  if (!list.length) return [];

  const maxBatches = Math.max(1, Number(options.maxBatches) || 8);
  const batches = [];

  if (list.length <= maxBatches) {
    // 章数不多，一章一批，最好控。
    list.forEach(chapter => batches.push({ chapters: [chapter] }));
  } else {
    // 章太多，按连续分组，让批数正好等于上限，余数摊到前几批。
    const base = Math.floor(list.length / maxBatches);
    const remainder = list.length % maxBatches;
    let cursor = 0;
    for (let index = 0; index < maxBatches; index += 1) {
      const size = base + (index < remainder ? 1 : 0);
      if (size <= 0) continue;
      batches.push({ chapters: list.slice(cursor, cursor + size) });
      cursor += size;
    }
  }

  return batches.map((batch, index) => ({
    index,
    total: batches.length,
    chapters: batch.chapters,
    label: batch.chapters.length === 1
      ? batch.chapters[0].title
      : `${batch.chapters[0].title} 等 ${batch.chapters.length} 章`
  }));
}

/** 每一批的改写指令。 */
export function buildBatchInstruction(batch, options = {}) {
  const total = batch.total;
  const position = `这是全文的第 ${batch.index + 1} / ${total} 批。`;
  const titles = batch.chapters.map(chapter => `「${chapter.title}」`).join("、");
  const perChapter = options.pagesPerChapter > 0
    ? `每章正文约 ${options.pagesPerChapter} 页（按 A4、华文楷体 10.5pt 估）。`
    : "";

  const lines = [
    position,
    "",
    `这一轮**只写**：${titles}。其他章节不要写，不要写目录、不要写封面、不要写总结全文。`,
    perChapter,
    "",
    "硬性要求：",
    "1. 章节标题沿用底稿原标题，一个字都不要改；层级用 `#` 表示一级章、`##` 表示节、`###` 表示小节。",
    "2. 标题编号按中文体例：章用「第一章：」，节用「一、」，小节用「（一）」。",
    "3. 按前面给的规则改写内容——清除非上市不适用的字段、收敛缺数据话术、去 AI 腔，但论证链一环都不能少。",
    "4. 直接从第一个章标题开始输出，不要在开头交代你在做什么。",
    "5. 写完本章就停，不要预告后面章节的内容。"
  ];

  if (batch.index > 0) {
    lines.push(
      "6. 上文已写过前面几章。本章不得重复前面章节的论述，需要引用时用「详见第X章」一句话带过。"
    );
  }
  if (batch.index < total - 1) {
    lines.push(
      `${batch.index > 0 ? 7 : 6}. 本章不要写「全书结论」「总结」这类收束全文的段落，后面还有章节。`
    );
  }
  return lines.join("\n");
}

/**
 * 合并各批正文。会做三件事：
 * ① 去掉模型爱加的整体代码块包裹；② 去掉重复出现的同名章标题；③ 补上空行。
 */
export function assembleReport(parts) {
  const chunks = (Array.isArray(parts) ? parts : [])
    .map(item => (typeof item === "string" ? item : item?.text) || "")
    .map(text => text.replace(/^\uFEFF/, "").trim())
    .filter(Boolean);

  const seenHeadings = new Set();
  const cleaned = chunks.map(text => {
    let body = text
      .replace(/^```(?:markdown|md)?\s*\n/i, "")
      .replace(/\n```\s*$/i, "")
      .trim();

    // 去掉模型在正文前加的「好的，这是第X章」之类的开场白
    body = body.replace(/^(好的|以下是|下面是)[^\n]{0,60}\n+/, "");

    return body;
  });

  const merged = [];
  for (const body of cleaned) {
    const lines = body.split("\n");
    const kept = [];
    for (const line of lines) {
      const heading = line.match(/^#{1,2}\s+(.+)$/);
      if (heading && /^第[一二三四五六七八九十百\d]+章/.test(heading[1].trim())) {
        const key = heading[1].replace(/\s/g, "");
        if (seenHeadings.has(key)) continue;
        seenHeadings.add(key);
      }
      kept.push(line);
    }
    const text = kept.join("\n").trim();
    if (text) merged.push(text);
  }

  return merged.join("\n\n").replace(/\n{4,}/g, "\n\n\n").trim() + "\n";
}

/** 非上市口径的合规红线词。机械扫描必须为 0。 */
const UNLISTED_REDLINES = ["买入", "卖出", "建仓", "加仓", "减仓", "仓位", "目标价", "上涨空间", "入池", "股票池", "建议持有"];

/**
 * 合并后的全文体检。这段是分章最容易出事的地方——每章自己都对，合起来对不上。
 * 不追求覆盖专家包 preflight_check.py 的全部 15 类，只抓能机械判定的硬伤。
 */
export function inspectReport(markdown, options = {}) {
  const text = String(markdown || "");
  const mode = String(options.mode || "").toUpperCase();
  const issues = [];
  const stats = {
    chars: text.length,
    chapters: 0,
    tables: 0,
    redlineHits: 0,
    residualFences: 0,
    residualSameAsAbove: 0,
    emptyCells: 0
  };

  const chapterMatches = text.match(/^#{1,2}\s*第[一二三四五六七八九十百\d]+章/gm) || [];
  stats.chapters = chapterMatches.length;

  const tableRows = text.split("\n").filter(line => /^\s*\|.*\|\s*$/.test(line));
  stats.tables = Math.max(0, (text.match(/^\s*\|[\s:|-]+\|\s*$/gm) || []).length);

  if (stats.chapters === 0) issues.push("正文里找不到任何「第X章」标题，合并可能失败");

  stats.residualFences = (text.match(/```/g) || []).length;
  if (stats.residualFences > 0) issues.push(`残留代码块围栏 ${stats.residualFences} 处`);

  stats.residualSameAsAbove = (text.match(/同上/g) || []).length;
  if (stats.residualSameAsAbove > 0) issues.push(`表格里残留「同上」${stats.residualSameAsAbove} 处，应写成「待核」`);

  // 空单元格：Markdown 表格里 || 或 | | 相邻。
  // 只统计不报问题——report-render.js 会按最大列数把每行补齐，不会出现列错位；
  // 这条在旧的 python 通道（doc_insert_markdown 会吞掉空单元格）才是硬伤。
  stats.emptyCells = (text.match(/\|[ \t]*\|/g) || []).length;

  if (mode === "C" || mode === "D") {
    for (const word of UNLISTED_REDLINES) {
      const hits = text.split(word).length - 1;
      if (hits > 0) {
        stats.redlineHits += hits;
        issues.push(`非上市口径出现买卖指令类词「${word}」${hits} 处`);
      }
    }
  }

  // 跨批重复：同一个章标题出现两次说明合并没有去重干净
  const headingList = text.match(/^#{1,2}\s*(第[一二三四五六七八九十百\d]+章[^\n]*)/gm) || [];
  const headingSeen = new Map();
  for (const line of headingList) {
    const key = line.replace(/^#+\s*/, "").replace(/\s/g, "");
    headingSeen.set(key, (headingSeen.get(key) || 0) + 1);
  }
  for (const [key, count] of headingSeen) {
    if (count > 1) issues.push(`章标题「${key}」重复 ${count} 次`);
  }

  if (stats.chars < 8000) issues.push(`全文仅 ${stats.chars} 字，明显偏短，可能中途截断`);

  return {
    ok: issues.length === 0,
    issues,
    stats,
    rows: tableRows.length
  };
}

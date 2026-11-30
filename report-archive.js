/**
 * 转换记录归档（服务端）。
 *
 * 背景：市场专员是一个共享账号，访客之间不能互相看见；但管理者必须能翻看
 * 「谁在什么时候转了什么」。所以这里只做两件事：
 *   1. 每份成功生成的报告落一份 markdown + 一行索引；
 *   2. 只允许带管理口令的人通过只读页面查看，访客侧完全不暴露。
 *
 * 保留策略（2026-12 管理者决定）：永久保留，不按时间自动删；要删由管理员在页面上手动删。
 * 但索引损坏的行、以及"只写了正文没写索引"的孤儿文件仍会自动清掉——那些是垃圾不是记录。
 * 正文是客户机密，所以不写日志、不进 trace、不在接口错误里回显。
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const ID_RE = /^\d{13}-[a-z0-9]{8}$/;

/** 数一数正文里有几张表：markdown 表格的分隔行形如 | --- | :--: | */
function countTables(markdown) {
  return (String(markdown).match(/^\s*\|[\s:|-]+\|\s*$/gm) || []).length;
}

export function createReportArchive({
  root,
  // 0 = 永不按时间清理（管理者要求永久保留）。传毫秒数则按该时长自动清。
  maxAgeMs = 0,
  // 条数上限只是个安全阀，防止有人把磁盘刷满；正常用量一年也到不了。
  maxEntries = 5000,
  log = console
} = {}) {
  const dir = root;
  const indexPath = join(dir, "index.jsonl");

  async function ensureDir() {
    await mkdir(dir, { recursive: true });
  }

  async function readIndex() {
    try {
      const content = await readFile(indexPath, "utf8");
      return content
        .split("\n")
        .filter(line => line.trim())
        .map(line => {
          try { return JSON.parse(line); } catch (error) { return null; }
        })
        .filter(Boolean);
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
  }

  /**
   * 收拾垃圾，不是删记录：只有索引坏行、按时间过期的（若配了保留期）、
   * 以及"有正文没索引"的孤儿文件会被清掉。正常记录永久保留。
   */
  async function purge() {
    const entries = await readIndex();
    const now = Date.now();
    const fresh = [];
    let removed = 0;
    for (const entry of entries) {
      const expired = maxAgeMs > 0 && entry && entry.ts && now - entry.ts > maxAgeMs;
      if (!entry || !entry.id || expired) {
        removed += 1;
        if (entry && entry.id && ID_RE.test(entry.id)) {
          await rm(join(dir, `${entry.id}.md`), { force: true }).catch(() => {});
        }
      } else {
        fresh.push(entry);
      }
    }
    // 索引里没有的孤儿正文也清掉（进程崩溃时可能只写了正文没写索引）
    let orphans = [];
    try {
      orphans = (await readdir(dir)).filter(name => name.endsWith(".md") && ID_RE.test(name.replace(/\.md$/, "")));
    } catch (error) {
      orphans = [];
    }
    const known = new Set(fresh.map(entry => `${entry.id}.md`));
    for (const name of orphans) {
      if (!known.has(name)) {
        await rm(join(dir, name), { force: true }).catch(() => {});
        removed += 1;
      }
    }
    if (removed > 0) {
      await writeFile(indexPath, fresh.map(entry => JSON.stringify(entry)).join("\n") + (fresh.length ? "\n" : ""), "utf8");
    }
    return { kept: fresh.length, removed };
  }

  /**
   * 记一份。返回索引条目（不含正文）。
   * entry.markdown 必填；其余为元信息，缺就是空。
   */
  async function record(entry = {}) {
    const markdown = String(entry.markdown || "");
    if (!markdown.trim()) return null;
    await ensureDir();
    const id = `${Date.now()}-${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    const ts = Date.now();
    await writeFile(join(dir, `${id}.md`), markdown, "utf8");
    const row = {
      id,
      ts,
      company: String(entry.company || "").slice(0, 40),
      mode: String(entry.mode || "").slice(0, 2),
      modeLabel: String(entry.modeLabel || "").slice(0, 40),
      chars: Number(entry.chars) || markdown.replace(/\s+/g, "").length,
      tables: Number(entry.tables) || countTables(markdown),
      durationMs: Number(entry.durationMs) || 0,
      // 访客标识只存指纹，不存原始 IP——够区分「是不是同一个人」，又留不下个人信息
      visitor: String(entry.visitor || "").slice(0, 16),
      traceId: String(entry.traceId || "").slice(0, 64)
    };
    await appendFile(indexPath, `${JSON.stringify(row)}\n`, "utf8");
    // 条数封顶，防止有人刷
    const all = await readIndex();
    if (all.length > maxEntries) {
      const keep = all.slice(-maxEntries);
      const drop = all.slice(0, all.length - maxEntries);
      for (const item of drop) {
        if (item.id && ID_RE.test(item.id)) {
          await rm(join(dir, `${item.id}.md`), { force: true }).catch(() => {});
        }
      }
      await writeFile(indexPath, keep.map(item => JSON.stringify(item)).join("\n") + "\n", "utf8");
    }
    return row;
  }

  async function list() {
    const entries = await readIndex();
    const now = Date.now();
    return entries
      .filter(entry => entry && entry.ts && (maxAgeMs <= 0 || now - entry.ts <= maxAgeMs))
      .sort((a, b) => b.ts - a.ts);
  }

  /** 管理员手动删一条：正文和索引行一起删，删完不留空壳。 */
  async function remove(id) {
    const key = String(id || "");
    if (!ID_RE.test(key)) return false;
    const entries = await readIndex();
    const kept = entries.filter(entry => entry.id !== key);
    const existed = kept.length !== entries.length;
    await rm(join(dir, `${key}.md`), { force: true });
    if (existed) {
      await writeFile(indexPath, kept.map(entry => JSON.stringify(entry)).join("\n") + (kept.length ? "\n" : ""), "utf8");
    }
    return existed;
  }

  async function read(id) {
    if (!ID_RE.test(String(id || ""))) return null;
    try {
      const markdown = await readFile(join(dir, `${id}.md`), "utf8");
      const entry = (await readIndex()).find(item => item.id === id) || { id, ts: 0 };
      return { ...entry, markdown };
    } catch (error) {
      return null;
    }
  }

  function startAutoPurge(intervalMs = 60 * 60 * 1000) {
    const timer = setInterval(() => {
      purge().catch(error => log.warn?.("[archive] 清理失败：", error && error.message ? error.message : error));
    }, intervalMs);
    timer.unref?.();
    return timer;
  }

  return { dir, maxAgeMs, record, list, read, remove, purge, startAutoPurge };
}

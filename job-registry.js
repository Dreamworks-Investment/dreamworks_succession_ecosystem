import { mkdir, writeFile, readdir, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

/**
 * 报告生成任务登记簿。
 *
 * 目的：一次详细版生成要跑 20~30 分钟，访客关掉页面也照跑，但管理员得能
 * 在任何一台机器上看到"现在谁在跑、跑到第几批、多久没动静了"。
 * 因此任务状态必须落在服务端——内存给实时查询用，data/jobs 落盘做兜底
 * （实例重启后仍能看到最近的任务痕迹）。
 */

const KEEP_FINISHED_MS = 24 * 60 * 60 * 1000; // 已完成任务保留 24 小时
const PERSIST_INTERVAL_MS = 5_000; // 写盘节流

export function createJobRegistry({ root = "", now = () => Date.now() } = {}) {
  const jobs = new Map();
  const lastPersist = new Map();
  const dir = root ? join(root, "jobs") : "";

  function snapshot(job) {
    const startedAt = job.startedAt;
    const endedAt = job.endedAt || null;
    return {
      id: job.id,
      sessionId: job.sessionId,
      mode: job.mode,
      modeLabel: job.modeLabel || "",
      status: job.status,
      stage: job.stage || "",
      stageText: job.stageText || "",
      batchIndex: job.batchIndex || 0,
      batchTotal: job.batchTotal || 0,
      chapters: job.chapters || 0,
      chars: job.chars || 0,
      clientIp: job.clientIp || "",
      traceId: job.traceId || "",
      error: job.error || "",
      startedAt,
      lastActivityAt: job.lastActivityAt,
      endedAt,
      elapsedMs: (endedAt || now()) - startedAt,
      idleMs: now() - job.lastActivityAt
    };
  }

  async function persist(job, force) {
    if (!dir) return;
    const last = lastPersist.get(job.id) || 0;
    if (!force && now() - last < PERSIST_INTERVAL_MS) return;
    lastPersist.set(job.id, now());
    try {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, `${job.id}.json`), JSON.stringify(snapshot(job), null, 2) + "\n", "utf8");
    } catch {
      /* 落盘失败不影响主流程：内存里还有 */
    }
  }

  async function loadFromDisk() {
    if (!dir) return 0;
    let names = [];
    try {
      names = await readdir(dir);
    } catch {
      return 0;
    }
    let loaded = 0;
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      try {
        const raw = JSON.parse(await readFile(join(dir, name), "utf8"));
        if (!raw?.id || jobs.has(raw.id)) continue;
        // 重启前还在跑的任务，重启后已不可能继续，标成 interrupted
        if (raw.status === "running") {
          raw.status = "interrupted";
          raw.error = "服务重启，任务已中断";
          raw.endedAt = raw.endedAt || now();
        }
        jobs.set(raw.id, raw);
        loaded += 1;
      } catch {
        /* 坏文件跳过 */
      }
    }
    return loaded;
  }

  function prune() {
    const cutoff = now() - KEEP_FINISHED_MS;
    for (const [id, job] of jobs) {
      if (job.status === "running") continue;
      const ended = job.endedAt || job.lastActivityAt || job.startedAt;
      if (ended < cutoff) {
        jobs.delete(id);
        lastPersist.delete(id);
        if (dir) void unlink(join(dir, `${id}.json`)).catch(() => {});
      }
    }
  }

  function start({ sessionId, mode, modeLabel, clientIp, traceId, chapters }) {
    prune();
    const job = {
      id: randomUUID(),
      sessionId,
      mode: mode || "",
      modeLabel: modeLabel || "",
      status: "running",
      stage: "outline",
      stageText: "正在读取底稿章节结构…",
      batchIndex: 0,
      batchTotal: 0,
      chapters: chapters || 0,
      chars: 0,
      clientIp: clientIp || "",
      traceId: traceId || "",
      error: "",
      startedAt: now(),
      lastActivityAt: now(),
      endedAt: null
    };
    jobs.set(job.id, job);
    void persist(job, true);
    return job;
  }

  /** 更新进度。text/chars 之类的高频事件由调用方自己节流。 */
  function touch(id, patch = {}) {
    const job = jobs.get(id);
    if (!job) return null;
    Object.assign(job, patch);
    job.lastActivityAt = now();
    void persist(job, patch.forcePersist === true);
    return job;
  }

  function finish(id, { chars, chapters, reportId } = {}) {
    const job = jobs.get(id);
    if (!job) return null;
    job.status = "done";
    job.stage = "done";
    job.stageText = "已完成";
    job.endedAt = now();
    job.lastActivityAt = job.endedAt;
    if (Number.isFinite(chars)) job.chars = chars;
    if (Number.isFinite(chapters)) job.chapters = chapters;
    if (reportId) job.reportId = reportId;
    void persist(job, true);
    return job;
  }

  function fail(id, message) {
    const job = jobs.get(id);
    if (!job) return null;
    job.status = "failed";
    job.stage = "failed";
    job.stageText = "已中断";
    job.error = String(message || "生成失败");
    job.endedAt = now();
    job.lastActivityAt = job.endedAt;
    void persist(job, true);
    return job;
  }

  /** 管理端列表：全部任务（含已完成的最近记录），按开始时间倒序。 */
  function list({ limit = 40 } = {}) {
    return [...jobs.values()]
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, limit)
      .map(snapshot);
  }

  function get(id) {
    const job = jobs.get(id);
    return job ? snapshot(job) : null;
  }

  /** 某会话当前是否有在跑的任务（前端断线重连时用来判断）。 */
  function findRunningBySession(sessionId) {
    for (const job of jobs.values()) {
      if (job.sessionId === sessionId && job.status === "running") return snapshot(job);
    }
    return null;
  }

  return { start, touch, finish, fail, list, get, findRunningBySession, loadFromDisk, snapshot };
}

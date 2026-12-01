/**
 * 管理者侧的转换记录接口（只读）。
 *
 * 为什么单独一把密码：市场专员是一个共享账号（大家都在用同一个入口），
 * 如果把记录挂在那把账号下面，等于把甲客户的底稿报告给乙客户看。
 * 所以这里强制走 MARKET_ADMIN_PASSWORD，与访客侧完全隔离。
 *
 * 只读为主：能看列表、能看单条正文；唯一的写操作是"删掉某条"，
 * 由管理员自己在页面上确认后删（不做批量、不做清空，误触也只丢一条）。
 * 未配置密码时一律 503，绝不"没配就放开"。
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const COOKIE_NAME = "dw_admin";
const DEFAULT_TTL_SECONDS = 8 * 60 * 60;
const MIN_PASSWORD_LENGTH = 8;

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

function digest(value) {
  return createHash("sha256").update(String(value), "utf8").digest();
}

/** 定长摘要后再比，长度不同也不会抛。 */
function safeEqual(left, right) {
  return timingSafeEqual(digest(left), digest(right));
}

function parseCookies(header = "") {
  return String(header).split(";").reduce((cookies, entry) => {
    const separator = entry.indexOf("=");
    if (separator < 1) return cookies;
    const key = entry.slice(0, separator).trim();
    const value = entry.slice(separator + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
    return cookies;
  }, {});
}

function isSecureRequest(req) {
  if (req.socket?.encrypted) return true;
  return String(req.headers?.["x-forwarded-proto"] || "")
    .split(",")[0]
    .trim()
    .toLowerCase() === "https";
}

export function createReportAdminApi({
  archive,
  jobs = null,
  sendJson,
  readJsonBody,
  assertWithinRateLimit,
  isSameOrigin,
  env = process.env
}) {
  // 允许用 | 分隔多个口令（他前后给过两个值，都留着免得记混）；单个值时行为不变。
  // 太短的口令直接忽略——宁可不认，也不能让"123"这种东西进来。
  const passwords = String(env.MARKET_ADMIN_PASSWORD || "")
    .split("|")
    .map(value => value.trim())
    .filter(value => value.length >= MIN_PASSWORD_LENGTH);
  const configured = passwords.length > 0;
  // 签名密钥从口令列表推出来：不需要再多配一个变量，改口令即让旧 cookie 全部失效。
  const key = createHash("sha256")
    .update(`mgc-report-admin:v1:${passwords.join("|")}`)
    .digest();
  const ttlSeconds = DEFAULT_TTL_SECONDS;

  function sign(exp) {
    return createHmac("sha256", key).update(String(exp)).digest("base64url");
  }

  function issueCookie(req) {
    const exp = Date.now() + ttlSeconds * 1000;
    const attributes = [
      `${COOKIE_NAME}=${exp}.${sign(exp)}`,
      "Path=/",
      "HttpOnly",
      "SameSite=Strict",
      `Max-Age=${ttlSeconds}`
    ];
    if (isSecureRequest(req)) attributes.push("Secure");
    return attributes.join("; ");
  }

  function authenticated(req) {
    if (!configured) return false;
    const raw = parseCookies(req.headers?.cookie)[COOKIE_NAME] || "";
    const separator = raw.indexOf(".");
    if (separator < 1) return false;
    const exp = Number(raw.slice(0, separator));
    const signature = raw.slice(separator + 1);
    if (!Number.isFinite(exp) || exp <= Date.now() || !signature) return false;
    return safeEqual(sign(exp), signature);
  }

  function guard(req, res) {
    if (!configured) {
      sendJson(res, 503, {
        ok: false,
        error: { code: "ADMIN_NOT_CONFIGURED", message: "尚未配置管理口令（MARKET_ADMIN_PASSWORD），转换记录暂不可查看。" }
      });
      return false;
    }
    if (!authenticated(req)) {
      sendJson(res, 401, { ok: false, error: { code: "ADMIN_AUTH_REQUIRED", message: "请先输入管理口令。" } });
      return false;
    }
    return true;
  }

  return async function handleReportAdminApi(req, res, pathname) {
    if (!pathname.startsWith("/api/market-admin")) return false;
    if (!isSameOrigin(req)) {
      sendJson(res, 403, { ok: false, error: { code: "ORIGIN_REJECTED", message: "仅允许从本站查看转换记录。" } });
      return true;
    }

    // 运行中任务看板：管理员在任何一台机器上都能看到谁在跑、跑到第几批、多久没动静
    if (pathname === "/api/market-admin/jobs" && req.method === "GET") {
      if (!guard(req, res)) return true;
      sendJson(res, 200, {
        ok: true,
        jobs: typeof jobs?.list === "function" ? jobs.list() : []
      });
      return true;
    }

    if (pathname === "/api/market-admin/status" && req.method === "GET") {
      sendJson(res, 200, { ok: true, configured, authenticated: authenticated(req) });
      return true;
    }

    if (pathname === "/api/market-admin/login" && req.method === "POST") {
      try {
        assertWithinRateLimit(req, "market-admin:login", 10, 15 * 60 * 1000);
        const body = await readJsonBody(req);
        if (!configured) {
          sendJson(res, 503, {
            ok: false,
            error: { code: "ADMIN_NOT_CONFIGURED", message: "尚未配置管理口令（MARKET_ADMIN_PASSWORD），转换记录暂不可查看。" }
          });
          return true;
        }
        if (!passwords.some(candidate => safeEqual(String(body.password || ""), candidate))) {
          sendJson(res, 401, { ok: false, error: { code: "INVALID_CREDENTIALS", message: "管理口令不正确。" } });
          return true;
        }
        res.setHeader("Set-Cookie", issueCookie(req));
        sendJson(res, 200, { ok: true, configured: true, authenticated: true });
        return true;
      } catch (error) {
        const statusCode = Number(error?.statusCode) || 500;
        sendJson(res, statusCode, {
          ok: false,
          error: {
            code: error?.code || "INTERNAL_ERROR",
            message: error?.message || "验证服务暂时不可用，请稍后重试。"
          }
        });
        return true;
      }
    }

    if (pathname === "/api/market-admin/logout" && req.method === "POST") {
      res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === "/api/market-admin/records" && req.method === "GET") {
      if (!guard(req, res)) return true;
      const records = await archive.list();
      // 保留期：0（或负数）表示永久，由管理员手动删
      const permanent = !(archive.maxAgeMs > 0);
      sendJson(res, 200, {
        ok: true,
        records,
        permanent,
        retentionHours: permanent ? null : Math.round(archive.maxAgeMs / 3600000)
      });
      return true;
    }

    /**
     * 导出全部记录成一个 .md 文件。
     * 为什么需要它：记录存在实例磁盘上，火山引擎重新发布通常会换一个新实例，
     * 旧记录不会跟着走。发布前点一次导出，就有一份可读的存档。
     */
    if (pathname === "/api/market-admin/export" && req.method === "GET") {
      if (!guard(req, res)) return true;
      const entries = await archive.list();
      const limit = 300;
      const picked = entries.slice(0, limit);
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
      const parts = [
        `# 梦工场 · 市场专员转换记录（导出 ${new Date().toLocaleString("zh-CN")}）`,
        "",
        `共 ${entries.length} 条，本次导出 ${picked.length} 条${entries.length > picked.length ? `（只导出最近 ${limit} 条）` : ""}。`,
        ""
      ];
      for (const entry of picked) {
        const record = await archive.read(entry.id).catch(() => null);
        parts.push(
          "---",
          "",
          `## ${entry.company || "未命名底稿"} · ${entry.modeLabel || entry.mode || ""}`,
          "",
          `${new Date(entry.ts).toLocaleString("zh-CN")} · 约 ${entry.chars} 字 · ${entry.tables} 张表 · 耗时 ${Math.round((entry.durationMs || 0) / 1000)} 秒`,
          "",
          record?.markdown || "（正文已不在）",
          ""
        );
      }
      const body = Buffer.from(parts.join("\n"), "utf8");
      res.writeHead(200, {
        "Content-Type": "text/markdown; charset=utf-8",
        "Content-Length": body.length,
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`转换记录-${stamp}.md`)}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(body);
      return true;
    }

    const recordMatch = pathname.match(/^\/api\/market-admin\/records\/([a-z0-9-]{1,32})$/i);
    if (recordMatch && req.method === "GET") {
      if (!guard(req, res)) return true;
      const record = await archive.read(recordMatch[1]);
      if (!record) {
        sendJson(res, 404, { ok: false, error: { code: "RECORD_NOT_FOUND", message: "这条记录不存在或已被删除。" } });
        return true;
      }
      sendJson(res, 200, { ok: true, record });
      return true;
    }

    // 手动删除：管理者自己点，删了就没了，所以前端必须先确认
    if (recordMatch && req.method === "DELETE") {
      if (!guard(req, res)) return true;
      if (typeof archive.remove !== "function") {
        sendJson(res, 501, { ok: false, error: { code: "NOT_SUPPORTED", message: "当前归档不支持删除。" } });
        return true;
      }
      const removed = await archive.remove(recordMatch[1]);
      if (!removed) {
        sendJson(res, 404, { ok: false, error: { code: "RECORD_NOT_FOUND", message: "这条记录不存在或已被删除。" } });
        return true;
      }
      sendJson(res, 200, { ok: true, id: recordMatch[1] });
      return true;
    }

    sendJson(res, 404, { ok: false, error: { code: "API_NOT_FOUND", message: "接口不存在。" } });
    return true;
  };
}

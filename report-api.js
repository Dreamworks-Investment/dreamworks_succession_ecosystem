/* 梦工场 · 报告生成接口（服务端排版）
 *
 * 为什么单开一个文件：server.js 已承载七块鉴权与静态服务，报告生成是独立能力。
 * 路由挂在 /api/market-agent/report/* 之下，复用现有的 market grant 守卫，
 * 不新增权限面，也不改动任何既有接口的行为。
 *
 * 本模块只做一件事：把「改写好的 Markdown」排成一份可交付的 docx。
 * 内容改写仍在云端专家侧，这里不调用任何模型——纯本地排版，因此：
 *   - 不需要 Word / WPS / 编辑器
 *   - 不需要联网
 *   - 同一份 Markdown 任何时候跑出来的页数与版式一致（可回归比对）
 *
 * 排版规格全部来自 report-render.js（与专家包 build_docx_portable.py 一一对应），
 * 本模块不重复定义任何版式参数，避免两处规格各改各的。
 */

import { readFileSync } from "node:fs";
import { renderReportDocx } from "./report-render.js";
import { renderReportPdf } from "./report-pdf.js";

const MAX_MARKDOWN_BYTES = 4 * 1024 * 1024;
const LIMIT = { scope: "report-render", limit: 30, windowMs: 15 * 60 * 1000 };
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const PDF_MIME = "application/pdf";

function badRequest(message, code = "INVALID_REQUEST") {
  const error = new Error(message);
  error.statusCode = 400;
  error.code = code;
  return error;
}

/* 文件名只留安全字符：中文、字母、数字、连字符、下划线、括号。
 * 其余一律换成下划线——避免 Content-Disposition 里出现引号/换行导致头注入。 */
function safeStem(value, fallback) {
  const raw = String(value || "").trim();
  if (!raw) return fallback;
  const cleaned = raw
    .replace(/[\\/:*?"<>|\r\n\t]+/g, "_")
    .replace(/\s+/g, " ")
    .slice(0, 80)
    .trim();
  return cleaned || fallback;
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

function parseInteger(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export function createReportApi({
  fileChannel = null,
  sendJson,
  readJsonBody,
  assertWithinRateLimit,
  clientAddress
} = {}) {
  if (typeof sendJson !== "function") throw new TypeError("createReportApi 需要 sendJson。");
  if (typeof readJsonBody !== "function") throw new TypeError("createReportApi 需要 readJsonBody。");

  async function readManifestSafe(sessionId) {
    if (!fileChannel || !sessionId) return { files: [] };
    try {
      return await fileChannel.readManifest(sessionId);
    } catch {
      return { files: [] };
    }
  }

  /* 从会话文件清单里挑封面图，只认 kind=image。 */
  /* 封面图按访客上传的顺序取，最多 3 张（与前端「封面图片最多 3 张」的限制一致）。
   * 指定了 coverWorkspacePath 时只认那一张——那是访客在前端挑过的主图。 */
  function pickCoverFiles(files, wanted) {
    const images = (files || []).filter(item => item.kind === "image" && item.absolutePath);
    if (!images.length) return [];
    if (wanted) {
      const hit = images.find(item => item.workspacePath === wanted || item.fileId === wanted || item.name === wanted);
      return hit ? [hit] : [];
    }
    return images.slice(0, 3);
  }

  function pickCoverFile(files, wanted) {
    const images = (files || []).filter(item => item.kind === "image");
    if (!images.length) return null;
    if (!wanted) return images[0];
    return (
      images.find(item => item.workspacePath === wanted) ||
      images.find(item => item.fileId === wanted) ||
      images.find(item => item.name === wanted) ||
      null
    );
  }

  /* 限流 + 请求体校验 + 封面挑选：docx 与 pdf 两条路由共用 */
  async function parseReportPayload(req, res) {
    if (assertWithinRateLimit) {
      try {
        assertWithinRateLimit(req, LIMIT.scope, LIMIT.limit, LIMIT.windowMs);
      } catch {
        sendJson(res, 429, {
          ok: false,
          error: { code: "RATE_LIMITED", message: "生成请求过于频繁，请稍后再试。" }
        });
        return null;
      }
    }

    let body;
    try {
      body = await readJsonBody(req, MAX_MARKDOWN_BYTES);
    } catch (error) {
      sendJson(res, error.statusCode || 400, {
        ok: false,
        error: { code: error.code || "INVALID_BODY", message: error.message || "请求无效。" }
      });
      return null;
    }

    const markdown = typeof body.markdown === "string" ? body.markdown : "";
    if (!markdown.trim()) {
      const error = badRequest("缺少正文 Markdown：report-render 需要先拿到改写后的正文。", "MARKDOWN_REQUIRED");
      sendJson(res, error.statusCode, { ok: false, error: { code: error.code, message: error.message } });
      return null;
    }

    const company = String(body.company || "").trim();
    if (!company) {
      const error = badRequest("缺少公司名称：封面与文件名都要用到。", "COMPANY_REQUIRED");
      sendJson(res, error.statusCode, { ok: false, error: { code: error.code, message: error.message } });
      return null;
    }

    let coverFile = null;
    let coverFiles = [];
    if (body.sessionId) {
      const manifest = await readManifestSafe(String(body.sessionId));
      coverFiles = pickCoverFiles(manifest.files, body.coverWorkspacePath);
      coverFile = coverFiles[0] || null;
    }
    return { body, markdown, company, coverFiles, coverFile };
  }

  function reportOptions({ body, coverFiles }) {
    return {
      markdown: body.markdown,
      frontMarkdown: typeof body.frontMarkdown === "string" ? body.frontMarkdown : "",
      company: String(body.company || "").trim(),
      series: String(body.series || "经典狠值系列"),
      versionLabel: String(body.versionLabel || ""),
      coverImages: coverFiles.map(file => ({ data: readFileSync(file.absolutePath), name: file.name })),
      tocMaxLevel: Math.min(Math.max(parseInteger(body.tocMaxLevel, 3), 1), 4),
      frontSize: parseInteger(body.frontSize, 10.5),
      frontLeading: parseInteger(body.frontLeading, 1.25),
      frontAfter: parseInteger(body.frontAfter, 5)
    };
  }

  function sendFile(res, buffer, mime, filename, coverFile) {
    const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Disposition": contentDisposition(filename),
      "Content-Length": payload.length,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Report-Cover": coverFile ? "image" : "brand",
      "X-Report-Bytes": String(payload.length)
    });
    res.end(payload);
  }

  async function handleRender(req, res) {
    const parsed = await parseReportPayload(req, res);
    if (!parsed) return;
    const { body, company, coverFiles, coverFile } = parsed;

    let buffer;
    try {
      buffer = renderReportDocx(reportOptions(parsed));
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: { code: "RENDER_FAILED", message: `报告排版失败：${error.message || error}` }
      });
      return;
    }

    const suffix = body.versionLabel ? `_${safeStem(body.versionLabel, "")}` : "";
    sendFile(res, buffer, DOCX_MIME, `${safeStem(company, "报告")}${suffix}.docx`, coverFile);
  }

  /* PDF：与 docx 同一套正文与封面输入，排成真正的 PDF 文件（不再只是打印窗口）。 */
  async function handlePdf(req, res) {
    const parsed = await parseReportPayload(req, res);
    if (!parsed) return;
    const { body, company, coverFiles, coverFile } = parsed;

    let buffer;
    try {
      buffer = await renderReportPdf(reportOptions(parsed));
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: { code: "PDF_RENDER_FAILED", message: `PDF 排版失败：${error.message || error}` }
      });
      return;
    }

    const suffix = body.versionLabel ? `_${safeStem(body.versionLabel, "")}` : "";
    sendFile(res, buffer, PDF_MIME, `${safeStem(company, "报告")}${suffix}.pdf`, coverFile);
  }

  return async function handleReportApi(req, res, pathname) {
    if (!pathname.startsWith("/api/market-agent/report")) return false;

    if (pathname === "/api/market-agent/report/health" && req.method === "GET") {
      sendJson(res, 200, {
        ok: true,
        renderer: "report-render.js",
        maxMarkdownBytes: MAX_MARKDOWN_BYTES,
        fileChannel: Boolean(fileChannel)
      });
      return true;
    }

    if (pathname === "/api/market-agent/report/render" && req.method === "POST") {
      await handleRender(req, res);
      return true;
    }

    if (pathname === "/api/market-agent/report/pdf" && req.method === "POST") {
      await handlePdf(req, res);
      return true;
    }

    sendJson(res, 404, { ok: false, error: { code: "NOT_FOUND", message: "接口不存在。" } });
    return true;
  };
}

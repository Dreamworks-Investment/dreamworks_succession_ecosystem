/**
 * 网站端的专家规则注入。
 *
 * 背景：专家包只装在本机「我的专家」里，网站调用的云端智能体拿不到它的 skills
 * （agentos 的 manifest 只保留 name/version/description/avatar，行为配置塞不进去）。
 * 所以由服务端把专家包里的改写规则原文拼进提示词，让云端按同一套口径改写。
 *
 * 规则文件来自 report-converter v1.4.4，原样保存在 report-spec/，改口径直接改文件。
 * 00-web-brief.md 是本仓库自己写的前置说明，用来覆盖专家包文档里"跑脚本/出 docx"的
 * 本地桌面端流程——云端没有脚本环境，也没有文件返回通道。
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SPEC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "report-spec");

const BRIEF_FILE = "00-web-brief.md";

/** 四种模式各要读哪些规则文件，取自专家包 references/mode-router.md 的分叉表。 */
const MODE_FILES = Object.freeze({
  A: ["listed-field-rules.md", "mode-a-detailed.md"],
  B: ["listed-field-rules.md", "mode-a-detailed.md", "lite-chapters.md"],
  C: ["content-rewrite-rules.md", "mode-c-detailed.md"],
  D: ["content-rewrite-rules.md", "mode-d-lite.md", "lite-chapters.md"]
});

const MODE_TITLES = Object.freeze({
  A: "A 模式 · 上市公司 详细版",
  B: "B 模式 · 上市公司 简版",
  C: "C 模式 · 非上市公司 详细版",
  D: "D 模式 · 非上市公司 简版"
});

const CACHE = new Map();

function readSpecFile(name) {
  if (CACHE.has(name)) return CACHE.get(name);
  const full = path.join(SPEC_DIR, name);
  const text = fs.readFileSync(full, "utf8").trim();
  CACHE.set(name, text);
  return text;
}

/**
 * 从会话上下文里定出模式代码。
 * 优先用前端传的 reportMode（A/B/C/D），退回 reportType + reportVersion 推导。
 * 非市场专员会话（例如身家诊断）没有这些字段，返回空串表示不注入。
 */
export function resolveReportMode(context) {
  if (!context || typeof context !== "object") return "";
  const explicit = String(context.reportMode || "").trim().toUpperCase();
  if (MODE_FILES[explicit]) return explicit;

  const type = String(context.reportType || "").trim().toLowerCase();
  const version = String(context.reportVersion || "").trim().toLowerCase();
  if (type !== "listed" && type !== "unlisted") return "";
  const brief = version === "brief";
  if (type === "listed") return brief ? "B" : "A";
  return brief ? "D" : "C";
}

/** 把模式代码翻成中文标题。服务端归档、页面提示都用它，别再各写一份。 */
export function reportModeTitle(mode) {
  return MODE_TITLES[String(mode || "").trim().toUpperCase()] || "";
}

/**
 * 拼出本次要注入的规则全文。没有模式时返回空串，调用方直接跳过注入。
 * @returns {{ mode: string, title: string, text: string, bytes: number }}
 */
export function buildReportSpec(context, options = {}) {
  const mode = resolveReportMode(context);
  if (!mode) return { mode: "", title: "", text: "", bytes: 0 };

  const files = options.files || MODE_FILES[mode];
  const parts = [
    readSpecFile(BRIEF_FILE),
    `# 本次模式：${MODE_TITLES[mode]}\n\n下面附上本模式的完整规则。请把它当作检查清单逐条落实，不要摘要化、不要跳读。`
  ];
  for (const name of files) {
    parts.push(`<rule-file name="${name}">\n${readSpecFile(name)}\n</rule-file>`);
  }
  const text = parts.join("\n\n");
  return { mode, title: MODE_TITLES[mode], text, bytes: Buffer.byteLength(text) };
}

/** 供 QA 与排查使用：列出每种模式实际会带哪些文件。 */
export function specPlan() {
  return Object.fromEntries(
    Object.entries(MODE_FILES).map(([mode, files]) => [mode, [BRIEF_FILE, ...files]])
  );
}

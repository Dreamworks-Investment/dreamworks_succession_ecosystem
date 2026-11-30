/**
 * 专家规则注入的静态自检 + 真实拼装冒烟。
 * 跑法：node qa/check-report-spec.mjs
 */

import { readFileSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failures = [];

function assert(condition, message) {
  if (!condition) failures.push(message);
}

function read(rel) {
  return readFileSync(path.join(ROOT, rel), "utf8");
}

/* ---------------- 1. 规则文件齐不齐 ---------------- */

const specDir = path.join(ROOT, "report-spec");
const required = [
  "00-web-brief.md",
  "listed-field-rules.md",
  "content-rewrite-rules.md",
  "mode-a-detailed.md",
  "mode-c-detailed.md",
  "mode-d-lite.md",
  "lite-chapters.md",
  "ai-tone-cleanup.md"
];
for (const name of required) {
  const full = path.join(specDir, name);
  assert(existsSync(full), `report-spec/${name} 必须存在`);
  if (existsSync(full)) {
    assert(statSync(full).size > 500, `report-spec/${name} 不能是空壳（当前 ${statSync(full).size} 字节）`);
  }
}

/* ---------------- 2. 前置说明必须覆盖掉本地脚本流程 ---------------- */

const brief = read("report-spec/00-web-brief.md");
assert(brief.includes("不要调用任何脚本"), "前置说明必须明确禁止调脚本");
assert(brief.includes("不要生成 docx"), "前置说明必须明确禁止生成 docx");
assert(brief.includes("```"), "前置说明必须提到不要用代码块包裹全文（这里是反例说明）");
assert(brief.includes("覆盖"), "前置说明必须声明它覆盖后面的本地流程章节");
assert(brief.includes("加粗只有两处"), "前置说明必须带加粗铁律");
assert(brief.includes("同上"), "前置说明必须带「禁止同上」铁律");

/* ---------------- 3. report-spec.js 的结构约束 ---------------- */

const specSrc = read("report-spec.js");
for (const mode of ["A", "B", "C", "D"]) {
  assert(new RegExp(`\\b${mode}: \\[`).test(specSrc), `report-spec.js 必须定义 ${mode} 模式的文件清单`);
}
assert(/A: \["listed-field-rules\.md", "mode-a-detailed\.md"\]/.test(specSrc), "A 模式应为「上市字段规则 + 上市详细版」");
assert(/B: \["listed-field-rules\.md", "mode-a-detailed\.md", "lite-chapters\.md"\]/.test(specSrc), "B 模式应在 A 的基础上加简版裁剪");
assert(/C: \["content-rewrite-rules\.md", "mode-c-detailed\.md"\]/.test(specSrc), "C 模式应为「非上市改写规则 + 非上市详细版」");
assert(/D: \["content-rewrite-rules\.md", "mode-d-lite\.md", "lite-chapters\.md"\]/.test(specSrc), "D 模式应为「非上市改写规则 + 非上市简版 + 简版裁剪」");
assert(specSrc.includes("report-spec"), "规则目录必须按 report-spec 解析，不能依赖调用方 cwd");
assert(specSrc.includes("CACHE"), "规则文件必须缓存，避免每次请求重读磁盘");

/* ---------------- 4. 注入点接得对不对 ---------------- */

const agentSrc = read("workbuddy-agent.js");
assert(agentSrc.includes('from "./report-spec.js"'), "workbuddy-agent.js 必须引入 report-spec.js");
assert(agentSrc.includes("config.reportSpecEnabled"), "必须有关闭开关，真专家上线后能一键停注入");
assert(agentSrc.includes("MARKET_REPORT_SPEC"), "关闭开关必须可由环境变量控制");
assert(
  agentSrc.indexOf("buildReportSpec(record.context)") < agentSrc.indexOf("const promptBytes = byteLength(outgoing)"),
  "规则必须在体积校验之前拼好，否则超限会被静默放过"
);
assert(
  agentSrc.includes("`${specMeta.text}\\n\\n---\\n\\n${envelope}`"),
  "规则要拼在提示词最前面，作为前置说明而不是附在末尾"
);
assert(agentSrc.includes("record.specInjected"), "必须记录是否已注入，避免每轮重复拼一遍几十 KB");
assert(
  agentSrc.includes("!record.specInjected && config.reportSpecEnabled"),
  "注入条件必须同时满足「未注入过」与「开关打开」"
);
assert(agentSrc.includes("reportSpecMode"), "诊断里要能看出这次注入了哪个模式");

/* ---------------- 5. 真实拼装冒烟 ---------------- */

const { buildReportSpec, resolveReportMode, specPlan } = await import("../report-spec.js");

assert(resolveReportMode({ reportMode: "c" }) === "C", "小写 c 也要能识别成 C 模式");
assert(resolveReportMode({ reportType: "unlisted", reportVersion: "brief" }) === "D", "缺 reportMode 时要能按类型+版本推出 D");
assert(resolveReportMode({ reportType: "listed", reportVersion: "full" }) === "A", "上市+详细应推出 A");
assert(resolveReportMode({}) === "", "没有模式字段时必须返回空，不能误注入到身家诊断");

const sizes = {};
for (const mode of ["A", "B", "C", "D"]) {
  const spec = buildReportSpec({ reportMode: mode });
  assert(spec.mode === mode, `${mode} 模式返回的 mode 不对`);
  assert(spec.text.includes(`<rule-file name="`), `${mode} 模式必须按文件标注来源，便于排查`);
  assert(spec.text.includes("本次模式"), `${mode} 模式必须写明本次模式名`);
  assert(spec.bytes > 20_000, `${mode} 模式的规则文本明显偏少（${spec.bytes} 字节），可能漏文件`);
  assert(spec.bytes < 120_000, `${mode} 模式规则过大（${spec.bytes} 字节），会挤压底稿可用长度`);
  sizes[mode] = spec.bytes;
}

const plan = specPlan();
assert(Object.keys(plan).length === 4, "specPlan 必须覆盖四种模式");
assert(plan.C.includes("content-rewrite-rules.md"), "C 模式清单里必须有非上市改写规则");

if (failures.length) {
  console.error("报告规则注入自检未通过：");
  for (const item of failures) console.error(`  ✗ ${item}`);
  process.exit(1);
}

console.log(`PASS report-spec（A ${sizes.A} / B ${sizes.B} / C ${sizes.C} / D ${sizes.D} 字节）`);

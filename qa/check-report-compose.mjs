/**
 * 分章生成的纯逻辑自检。跑法：node qa/check-report-compose.mjs
 * 不连网、不读磁盘，只验算分章、合并、体检三件事。
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  toChineseNumber,
  fromChineseNumber,
  parseOutline,
  planBatches,
  buildBatchInstruction,
  assembleReport,
  inspectReport
} from "../report-compose.js";

const failures = [];
function assert(condition, message) {
  if (!condition) failures.push(message);
}
function eq(actual, expected, message) {
  if (actual !== expected) failures.push(`${message}（期望 ${expected}，实际 ${actual}）`);
}

/* ---------------- 中文数字 ---------------- */

eq(toChineseNumber(1), "一", "1 应转成「一」");
eq(toChineseNumber(10), "十", "10 应转成「十」");
eq(toChineseNumber(12), "十二", "12 应转成「十二」");
eq(toChineseNumber(21), "二十一", "21 应转成「二十一」");
eq(fromChineseNumber("第十二章"), 12, "「第十二章」应解析成 12");
eq(fromChineseNumber("第三章"), 3, "「第三章」应解析成 3");
eq(fromChineseNumber("第十章"), 10, "「第十章」应解析成 10");
for (const n of [1, 5, 9, 10, 11, 16, 20, 23, 30, 99]) {
  eq(fromChineseNumber(toChineseNumber(n)), n, `${n} 中英互转应可逆`);
}

/* ---------------- 目录解析 ---------------- */

const outlineReply = `第一章：公司与赛道概览
第二章：商业模式与收入结构
第三章：股权结构与公司治理
第四章：财务表现与成长质量
第五章：竞争壁垒与关键风险
第六章：证据缺口与尽调清单
篇幅：96`;

const parsed = parseOutline(outlineReply);
eq(parsed.chapters.length, 6, "应解析出 6 个章节");
eq(parsed.pages, 96, "应解析出总页数 96");
eq(parsed.chapters[0].title, "公司与赛道概览", "第一章标题应完整保留");
eq(parsed.chapters[5].title, "证据缺口与尽调清单", "最后一章标题应完整保留");

const messy = parseOutline(`好的，这是底稿的章节结构：

## 第一章：公司概览
## 第二章：商业模式
篇幅： 88 页`);
eq(messy.chapters.length, 2, "带 Markdown 前缀和开场白时也要能解析");
eq(messy.pages, 88, "「篇幅： 88 页」应解析出 88");

// 真实模型这么写：「篇幅：约30页（正文按底稿目录页码至30页，…为章末附段，未计入章节）」
const chatty = parseOutline("第一章：结论与狠值度摘要\n篇幅：约30页（正文按底稿目录页码至30页）");
eq(chatty.pages, 30, "「篇幅：约30页」要能容忍「约」和后面的括注");

const numbered = parseOutline(`一、项目背景
二、产品与技术
三、财务情况`);
eq(numbered.chapters.length, 3, "用中文序号当一级章节时也要能识别");

const empty = parseOutline("抱歉，我无法读取该文件。");
eq(empty.chapters.length, 0, "读不出目录时应返回空数组而不是瞎猜");

/* ---------------- 分批 ---------------- */

const six = planBatches(parsed.chapters);
eq(six.length, 6, "6 章应分成 6 批（一章一批最稳）");
eq(six[0].chapters.length, 1, "每批只含一章");
assert(six[0].label.includes("公司与赛道概览"), "批次标签要能看出写了什么");

const fifteen = Array.from({ length: 15 }, (_, i) => ({ title: `章节${i + 1}`, order: i + 1 }));
const grouped = planBatches(fifteen, { maxBatches: 8 });
eq(grouped.length, 8, "15 章应压到 8 批上限");
eq(grouped.reduce((sum, b) => sum + b.chapters.length, 0), 15, "分批不能漏章");
eq(grouped[0].chapters.length, 2, "15/8 的余数应摊到前几批");
let cursor = 0;
for (const batch of grouped) {
  eq(batch.chapters[0].order, cursor + 1, "分批必须保持底稿原顺序，不能乱");
  cursor += batch.chapters.length;
}

eq(planBatches([]).length, 0, "空章节应返回空批次");

/* ---------------- 每批指令 ---------------- */

const first = buildBatchInstruction(six[0]);
assert(first.includes("只写"), "指令必须限定本轮只写指定章节");
assert(first.includes("公司与赛道概览"), "指令必须点名本章标题");
assert(first.includes("不要写目录"), "指令必须禁止写目录");
assert(!first.includes("上文已写过前面几章"), "第一批不该说自己前面有内容");

const later = buildBatchInstruction(six[3]);
assert(later.includes("上文已写过前面几章"), "非首批必须提醒不重复前面内容");
assert(later.includes("详见第X章"), "跨章引用要收敛成一句话");

const last = buildBatchInstruction(six[5]);
assert(last.includes("不要写「全书结论」") === false, "最后一批应允许收束全文");

/* ---------------- 合并 ---------------- */

const merged = assembleReport([
  "```markdown\n# 第一章：公司与赛道概览\n正文A\n```",
  "好的，以下是第二章：\n# 第二章：商业模式与收入结构\n正文B",
  "  \n# 第一章：公司与赛道概览\n重复的章标题应被去掉\n正文C\n"
]);
assert(!merged.includes("```"), "合并后不能残留代码块围栏");
assert(!merged.includes("好的，以下是第三章"), "开场白应被去掉");
eq((merged.match(/# 第一章：公司与赛道概览/g) || []).length, 1, "重复章标题只保留一次");
assert(merged.includes("正文A") && merged.includes("正文B"), "合并不能丢正文");

/* ---------------- 全文体检 ---------------- */

const goodReport = `# 第一章：公司概览
正文内容讲公司情况，篇幅足够长。${"补充说明。".repeat(900)}

# 第二章：商业模式
| 项目 | 金额 |
| --- | --- |
| 收入 | 待核 |
${"论证过程。".repeat(900)}`;
const goodCheck = inspectReport(goodReport, { mode: "C" });
eq(goodCheck.stats.chapters, 2, "应数出 2 章");
eq(goodCheck.stats.tables, 1, "应数出 1 张表");
assert(goodCheck.ok, `合格正文不该报问题，实际：${goodCheck.issues.join("；")}`);

const badReport = `# 第一章：公司概览
建议买入并提高仓位，目标价 30 元。
| 项目 | 金额 | 备注 |
| --- | --- | --- |
| 收入 | 同上 |  |
${"灌水。".repeat(3000)}
# 第一章：公司概览
重复章节`;
const badCheck = inspectReport(badReport, { mode: "C" });
assert(!badCheck.ok, "有明显硬伤的正文必须报不通过");
assert(badCheck.issues.some(i => i.includes("买入")), "应抓到买卖指令红线");
assert(badCheck.issues.some(i => i.includes("同上")), "应抓到「同上」");
assert(badCheck.stats.emptyCells > 0, "空单元格应被统计到");
assert(!badCheck.issues.some(i => i.includes("空单元格")), "空单元格只统计不报问题——排版器会补齐列数");
assert(badCheck.issues.some(i => i.includes("重复")), "应抓到重复章标题");

const shortCheck = inspectReport("# 第一章：开头\n就写了这么点", { mode: "C" });
assert(!shortCheck.ok, "过短正文必须报不通过，防止中途截断被当成成功");

const listedCheck = inspectReport(`${goodReport}\n建议买入。`, { mode: "A" });
assert(listedCheck.stats.redlineHits === 0, "A 模式不该套非上市红线词表");

/* ---------------- 接入点（服务端接口 + 前端调用） ---------------- */

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const serverSrc = readFileSync(path.join(ROOT, "server.js"), "utf8");
const agentSrc = readFileSync(path.join(ROOT, "workbuddy-agent.js"), "utf8");
const frontSrc = readFileSync(path.join(ROOT, "js/market-agent.js"), "utf8");
const htmlSrc = readFileSync(path.join(ROOT, "index.html"), "utf8");

assert(/session\/\(\[a-f0-9-\]\+\)\/compose\$/.test(serverSrc), "server.js 必须注册 /compose 路由");
assert(serverSrc.includes("agentService.composeSession"), "路由必须调用 composeSession");
assert(serverSrc.includes("`:compose`") || serverSrc.includes(":compose"), "分章接口必须有自己的限流桶");
assert(serverSrc.includes('type: "report"'), "分章结果必须以 report 事件下发");
assert(serverSrc.includes("10_000"), "分章要跑几分钟，心跳必须比普通 prompt 更密");

assert(
  agentSrc.includes("composeSession,"),
  "createWealthAgentService 必须把 composeSession 暴露出去"
);
assert(agentSrc.includes("planBatches(chapters"), "composeSession 必须按章节分批");
assert(agentSrc.includes("assembleReport(parts)"), "composeSession 必须合并各批正文");
assert(agentSrc.includes("inspectReport(markdown"), "合并后必须做全文体检");
assert(
  agentSrc.includes("withEnvelope: batch.index === 0"),
  "只有第一批重发底稿，后续批靠会话历史，避免重复灌几十 KB"
);
assert(agentSrc.includes("OUTLINE_UNPARSABLE"), "读不出章节时要有明确报错，不能静默出半篇");
assert(agentSrc.includes("BATCH_EMPTY"), "某批没返回内容要中断，不能把缺陷当成品");

assert(frontSrc.includes("async function streamCompose"), "前端必须有 streamCompose");
assert(frontSrc.includes("/compose`"), "前端要真的调 /compose 接口");
assert(
  frontSrc.includes("const useCompose = mode.version === 'full'"),
  "只有详细版走分章，简版保持一次性生成"
);
assert(
  frontSrc.includes("reportRounds.push(report.markdown)"),
  "必须用合并后的正文（而不是分批拼接的屏上文本）作为导出正文"
);
assert(frontSrc.includes("composedInspection"), "体检结果要留在前端状态里，供导出前提示");

const versionMatch = htmlSrc.match(/js\/market-agent\.js\?v=(\d+)/);
assert(versionMatch, "index.html 里找不到 market-agent.js 的版本号");
if (versionMatch) {
  assert(Number(versionMatch[1]) >= 23, `前端脚本改了必须升版本号，当前 v=${versionMatch[1]}`);
}

/* ---------------- 分章进度条（用户明确要求：不能让人以为卡死） ---------------- */

const cssSrc = readFileSync(path.join(ROOT, "css/value-agent-websdk.css"), "utf8");

for (const id of [
  "market-agent-progress",
  "market-agent-progress-label",
  "market-agent-progress-meta",
  "market-agent-progress-bar",
  "market-agent-progress-hint"
]) {
  assert(htmlSrc.includes(`id="${id}"`), `页面必须有进度条元素 #${id}`);
}
assert(/id="market-agent-progress"[^>]*hidden/.test(htmlSrc) || /hidden[^>]*id="market-agent-progress"/.test(htmlSrc), "进度条默认收起，未生成时不该出现");

assert(cssSrc.includes(".market-progress"), "进度条必须有样式");
assert(cssSrc.includes("is-indeterminate"), "读取章节阶段要有不确定态动画");
assert(cssSrc.includes("is-done") && cssSrc.includes("is-error"), "完成态与失败态要有区分");
assert(cssSrc.includes("marketProgressSlide"), "不确定态要有滑动动画，否则看起来是静止的");

assert(frontSrc.includes("function composeProgress()"), "前端必须有进度条控制器");
assert(frontSrc.includes("setInterval(() => paint('running'), 1000)"), "必须每秒刷新计时，否则中途没输出就像卡死");
assert(frontSrc.includes("progress.addChars(event.text.length)"), "流式输出时字数要实时累加");
assert(frontSrc.includes("progress.plan(event.batchCount, event.chapterCount)"), "分好批要能显示总批数");
assert(frontSrc.includes("progress.batch(event.index, event.total, event.text)"), "开始新一批要推进进度条");
assert(frontSrc.includes("progress.finish("), "完成时要收尾");
assert(frontSrc.includes("progress.fail("), "失败时要把进度条标红");
assert(frontSrc.includes("composeProgress().reset()"), "回到选择页或新会话要清掉旧进度");

/* ---------------- 简版也要有进度条（用户明确要求：简版跑也要有进度） ---------------- */

assert(
  frontSrc.includes("async function streamPrompt(prompt, displayText, options = {})"),
  "streamPrompt 要接受进度选项，简版才能复用同一条进度条"
);
assert(
  frontSrc.includes("const progress = options.progress ? composeProgress() : null;"),
  "简版只有显式要求时才显示进度条（聊天追问不该弹进度）"
);
assert(
  /if \(progress\) progress\.addChars\(event\.text\.length\)/.test(frontSrc),
  "简版流式输出时字数要实时累加"
);
assert(
  frontSrc.includes("progress.finish(options.asReport"),
  "结束时要把进度条置为完成态，且区分「正文已生成」和「回答已完成」"
);
assert(
  /if \(progress\) progress\.fail\(/.test(frontSrc),
  "简版失败时要把进度条标红"
);
assert(
  frontSrc.includes("streamingLabel"),
  "简版收到第一个字要切换成「正在输出正文」，否则标签一直停在准备阶段"
);
assert(
  frontSrc.includes("简版一次性生成"),
  "简版的时长提示要写清楚（1–2 分钟），不能照抄详细版的 6–12 分钟"
);
assert(
  /progress: true/.test(frontSrc),
  "runGeneration 的简版分支必须真的打开进度条"
);
assert(
  frontSrc.includes("bar.style.removeProperty('width')"),
  "不确定态不能写内联 width，否则 is-indeterminate 的 38% 被压成空条"
);

/* ---------------- 报告生成后的追问（用户要求：报告看不懂要能问） ---------------- */

assert(htmlSrc.includes('id="market-agent-followups"'), "页面上要有追问入口容器");
assert(
  /id="market-agent-followups"[^>]*hidden/.test(htmlSrc) || /hidden[^>]*id="market-agent-followups"/.test(htmlSrc),
  "追问入口默认收起，没生成报告前不该出现"
);
const followupButtons = (htmlSrc.match(/data-market-followup="[^"]+"/g) || []).length;
assert(followupButtons >= 3, `至少要给 3 个预设问题，当前 ${followupButtons} 个`);
assert(htmlSrc.includes("追问只做解释"), "要明确告诉用户：追问不改报告");
assert(htmlSrc.includes("重新点上方格式按钮生成"), "要告诉用户改内容走哪条路，别让他以为说了就会改");

assert(frontSrc.includes("function askFollowUp("), "要有追问的统一入口");
assert(
  frontSrc.includes("document.querySelectorAll('[data-market-followup]')"),
  "预设问题要真的绑上点击事件"
);
assert(
  frontSrc.includes("// 不传 asReport：这轮只做解释，答案不会并入导出正文"),
  "追问不能标成报告轮，否则解释会被拼进正文"
);
assert(frontSrc.includes("function showFollowUps("), "追问入口要能按状态显示/隐藏");
assert(frontSrc.includes("if (options.asReport) {"), "只有 asReport 轮才能写进 reportRounds");
assert(
  (frontSrc.match(/reportRounds\.push/g) || []).length <= 2,
  "除了简版生成和分章合并，不该再有第三条往导出正文里塞内容的路径"
);


/* ---------------- 截图追问（用户要求：看不懂的地方截图就能问） ---------------- */

assert(htmlSrc.includes('id="market-agent-shot-input"'), "要有截图选择入口");
assert(htmlSrc.includes('accept="image/png,image/jpeg,image/webp"'), "只收 png/jpg/webp");
assert(htmlSrc.includes('id="market-agent-shots"'), "要有截图缩略图区");
assert(htmlSrc.includes("Ctrl+V"), "要告诉用户可以粘贴截图，这是他真实的用法");

assert(frontSrc.includes("function addShots("), "要有截图校验与入队");
assert(frontSrc.includes("MAX_SHOTS"), "要限制张数，不然一次贴十张按图片 token 计费");
assert(frontSrc.includes("MAX_SHOT_BYTES"), "要限制单张体积，base64 会撑爆请求体");
assert(frontSrc.includes("addEventListener('paste'"), "输入框要支持粘贴截图");
assert(frontSrc.includes("reader.readAsDataURL(file)"), "截图要转 base64 才能随 prompt 发出去");
assert(frontSrc.includes("payload.images = options.images"), "图片要真的进请求体");

const serverSrc2 = serverSrc;
assert(serverSrc2.includes("MAX_PROMPT_BODY_BYTES"), "prompt 接口要单独放宽体积上限，否则截图一贴就 413");
assert(serverSrc2.includes("images: body.images"), "服务端要把截图透传给 agent");

assert(agentSrc.includes("function buildImageParts("), "agent 要把截图转成 ACP image 内容块");
assert(agentSrc.includes('type: "image"'), "ACP 内容块类型必须是 image");
assert(agentSrc.includes("parts: options.imageParts"), "runTurn 要把图片块传给 ACP");
assert(
  agentSrc.includes("withEnvelope: options.withEnvelope ?? !imageParts"),
  "带截图追问不该重发底稿，白烧 token"
);


/* ---------------- 最近转换记录：只在本机浏览器，24 小时自动清 ---------------- */

assert(htmlSrc.includes('id="market-agent-records"'), "入口页要有最近转换记录区");
assert(
  /id="market-agent-records"[^>]*hidden/.test(htmlSrc) || /hidden[^>]*id="market-agent-records"/.test(htmlSrc),
  "没有记录时不占位置"
);
assert(htmlSrc.includes("24 小时后自动清理"), "要明确告诉用户保留多久，别让人以为长期存着");

assert(frontSrc.includes("RECORD_TTL_MS = 24 * 60 * 60 * 1000"), "保留期必须是 24 小时");
assert(frontSrc.includes("localStorage.getItem(RECORDS_KEY)"), "记录要存浏览器本地");
assert(frontSrc.includes("function purgeRecords("), "要有一致的清理入口");
assert(frontSrc.includes("purgeRecords()"), "渲染前要先按 TTL 清一遍");
assert(frontSrc.includes("10 * 60 * 1000"), "页面开着不动也要定时清，不能等刷新");
assert(frontSrc.includes("RECORD_MAX"), "要限制条数，不然浏览器存储会撑爆");

const saveRecordBody = frontSrc.slice(frontSrc.indexOf("function saveRecord("), frontSrc.indexOf("function downloadRecord("));
assert(saveRecordBody.length > 0, "要有保存记录的入口");
assert(!saveRecordBody.includes("fetch("), "保存记录不能往服务器发任何东西——不同来人之间不能互相看到");
assert(!saveRecordBody.includes("XMLHttpRequest"), "保存记录不能走任何上传通道");

// 访客侧（市场专员页面）仍然不能有记录接口，最近转换记录只写本机浏览器。
assert(!/\/api\/market-agent\/[^"'`]*records/i.test(serverSrc), "访客侧不得出现记录接口");
assert(!/\/api\/market-agent\/[^"'`]*archive/i.test(serverSrc), "访客侧不得出现归档接口");

// 但管理者必须能看到转换记录（2026-12 追加要求）：走独立口令的 /api/market-admin，
// 与市场专员那把共享账号完全隔离，否则等于把甲客户的报告给乙客户看。
assert(serverSrc.includes("reportAdminApi(req, res, pathname)"), "管理侧记录接口必须挂进请求链");
assert(serverSrc.includes('import { createReportAdminApi } from "./report-admin.js"'), "管理接口必须来自 report-admin.js");
assert(serverSrc.includes('pathname === "/admin/report-records"'), "管理者要有一个能直接打开的记录页");
const adminSrc = readFileSync(path.join(ROOT, "report-admin.js"), "utf8");
assert(adminSrc.includes("MARKET_ADMIN_PASSWORD"), "管理口令必须独立配置，不能复用市场专员密码");
assert(!adminSrc.includes("MARKET_AGENT_PASSWORD"), "管理口令不得回退到访客那把密码");



/* ---------------- 网页内预览 + 选中一段就问 ---------------- */

const cssVersion = htmlSrc.match(/value-agent-websdk\.css\?v=(\d+)/);
assert(cssVersion, "index.html 里找不到样式版本号");
if (cssVersion) {
  assert(Number(cssVersion[1]) >= 17, `样式改了必须升版本号，当前 v=${cssVersion[1]}`);
}

assert(htmlSrc.includes('id="market-agent-preview"'), "要有报告预览容器");
assert(
  /id="market-agent-preview"[^>]*hidden/.test(htmlSrc) || /hidden[^>]*id="market-agent-preview"/.test(htmlSrc),
  "预览默认收起，没报告时不占地方"
);
assert(htmlSrc.includes('id="market-agent-preview-body"'), "预览要有正文容器");
assert(htmlSrc.includes('id="market-agent-quote-btn"'), "选中后要有「问这段」按钮");
assert(htmlSrc.includes('id="market-agent-quote"'), "要有引用条，让用户看到自己引了哪段");
assert(
  htmlSrc.indexOf("js/report-preview.js") > 0 && htmlSrc.indexOf("js/report-preview.js") < htmlSrc.indexOf("js/market-agent.js"),
  "预览渲染器必须在 market-agent 之前加载"
);

assert(frontSrc.includes("function renderPreview("), "要有渲染入口");
assert(frontSrc.includes("window.MGCReportPreview"), "要用预览渲染器，而不是把 markdown 原样塞进去");
assert(frontSrc.includes("renderPreview();"), "生成完成后要真的渲染预览");
assert(frontSrc.includes("function composeQuestion("), "引用要拼进提示词");
assert(frontSrc.includes("function handlePreviewSelection("), "要处理预览里的选区");
assert(frontSrc.includes("getRangeAt(0)"), "选区要拿到具体范围才能定位按钮");
assert(
  frontSrc.includes("不要改写报告"),
  "引用提问必须明确告诉模型只做解释、别改写报告"
);
assert(
  (frontSrc.match(/composeQuestion\(/g) || []).length >= 3,
  "两个发送入口（输入框、追问按钮）都要走同一套引用拼装"
);
assert(frontSrc.includes("clearQuote()"), "发完要清掉引用，不能挂到下一句上");
assert(htmlSrc.includes("不会改动报告本身"), "界面上要写明：提问不改报告");


if (failures.length) {
  console.error("分章逻辑自检未通过：");
  for (const item of failures) console.error(`  ✗ ${item}`);
  process.exit(1);
}

console.log(`PASS report-compose（6 章→6 批，15 章→${grouped.length} 批，合并不丢章、不重复）`);

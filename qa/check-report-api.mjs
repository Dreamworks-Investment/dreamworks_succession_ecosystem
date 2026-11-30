import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { renderReportDocx } from '../report-render.js';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

const server = read('server.js');
const api = read('report-api.js');

// 路由挂载与鉴权边界
assert(server.includes('import { createReportApi } from "./report-api.js"'), 'server 必须引入报告生成接口');
assert(server.includes('createReportApi({'), 'server 必须实例化报告生成接口');
assert(server.includes('if (await reportApi(req, res, pathname)) return;'), 'server 必须注册报告生成接口路由');
assert(server.includes('readJsonBody(req, maxBytes = MAX_JSON_BODY_BYTES)'), 'readJsonBody 必须支持自定义上限（正文可达数 MB）');

// 端点只挂在 market 前缀下，复用既有 grant 守卫，不新增权限面
assert(api.includes('"/api/market-agent/report"'), '接口必须挂在 /api/market-agent/report 前缀下');
assert(api.includes('pathname.startsWith("/api/market-agent/report")'), '接口必须按前缀判定');
assert(!api.includes('"cases"') && !api.includes('"value"'), '报告接口不得自行判定其他 scope');

// 输入校验与安全
assert(api.includes('MARKDOWN_REQUIRED'), '必须拦截缺少正文的请求');
assert(api.includes('COMPANY_REQUIRED'), '必须拦截缺少公司名的请求');
assert(api.includes('filename*=UTF-8') || api.includes("filename*=UTF-8''"), '下载文件名必须做 RFC 5987 中文编码');
assert(api.includes('no-store'), '报告响应不得被缓存');
assert(api.includes('RATE_LIMITED'), '报告生成必须有限流');

// 排版规格不重复定义：只允许从 report-render.js 取
assert(api.includes('import { renderReportDocx } from "./report-render.js"'), '版式必须复用 report-render.js');
assert(!api.includes('华文楷体'), '接口层不得硬编码字体（规格只在 report-render.js 一处）');
assert(!api.includes('pgMar'), '接口层不得硬编码页面参数');

// 冒烟：真实渲染一份最小报告，确认能出合法 zip（docx 即 zip）
const buf = renderReportDocx({
  markdown: '# 一、测试章节\n\n这是一段正文。\n\n## （一）子节\n\n- 要点一\n- 要点二\n\n| 指标 | 数值 |\n| --- | --- |\n| 投资额 | 3,000 万 |\n',
  company: '测试公司',
  versionLabel: '简版'
});
assert(Buffer.isBuffer(buf), 'renderReportDocx 必须返回 Buffer');
assert(buf.length > 2000, `最小报告不应小于 2KB，实际 ${buf.length}`);
assert(buf[0] === 0x50 && buf[1] === 0x4b, 'docx 必须是合法 zip（PK 头）');

// 前端接线：生成 .docx 必须优先走服务端完整排版，失败才回退浏览器光板
const html = read('index.html');
const client = read('js/market-agent.js');
assert(html.includes('id="market-agent-company"'), '生成区必须有标的公司名称输入（封面与文件名依赖它）');
assert(client.includes('downloadDocxViaServer'), 'docx 导出必须先尝试服务端排版');
assert(client.includes('`${API}/report/render`'), 'docx 导出必须调用 /report/render');
assert(client.includes('api.downloadDocx(payload)'), '服务端不可用时必须保留浏览器端回退');
assert(client.includes('请先填写标的公司名称'), '缺少公司名必须在前端拦截并提示');
assert(/market-agent\.js\?v=(\d+)/.test(html) && Number(RegExp.$1) >= 15, 'market-agent.js 版本号必须升级（防旧缓存）');
assert(/value-agent-websdk\.css\?v=(\d+)/.test(html) && Number(RegExp.$1) >= 10, 'css 版本号必须升级（防旧缓存）');

// 第一层：两个窗口。战略定位未完成时必须落在占位页，不得伪装成可用功能
assert(html.includes('id="market-agent-hub"'), '进入市场专员必须先看到两个窗口的选择页');
assert(html.includes('data-market-window="value"') && html.includes('确定性狠值报告'), '必须提供「确定性狠值报告」窗口');
assert(html.includes('data-market-window="strategy"') && html.includes('战略定位报告'), '必须提供「战略定位报告」窗口');
assert(html.includes('id="market-agent-strategy-coming"'), '战略定位必须有占位页，不能是死链接');
const launchTag = html.match(/<section[^>]*id="market-agent-launch"[^>]*>/)?.[0] || '';
assert(launchTag.includes('hidden'), '模块选择层默认收起，避免与选择页同时出现');
assert(client.includes('function marketShowHub(') && client.includes('window.marketShowHub = marketShowHub'), '必须能返回选择页');
assert(client.includes('marketShowHub({ scroll: false })'), '进入市场专员时默认落在选择页');

// 模块选择层的「返回」必须回到上一层（两个窗口），不能直接跳回狠值投资首页
const returnBtn = html.match(/<button[^>]*class="market-report-return"[^>]*>/)?.[0] || '';
assert(returnBtn.includes('marketShowHub()'), '模块选择层的返回必须回到上一层');
assert(!returnBtn.includes('marketShowIntro'), '模块选择层的返回不得直接跳回狠值投资首页');

console.log(`PASS report-api（冒烟输出 ${buf.length} 字节）`);

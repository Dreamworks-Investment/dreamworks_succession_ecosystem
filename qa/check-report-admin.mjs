/**
 * 管理者转换记录的回归检查。
 *
 * 盯三件事：
 *   1. 只有带管理口令的人能看到记录，访客侧没有任何入口；
 *   2. 记录是服务端在"真出报告"那一刻写的，访客伪造不了，追问也不会污染；
 *   3. 24 小时后正文和索引真的会消失。
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { createReportArchive } from '../report-archive.js';
import { createReportAdminApi } from '../report-admin.js';
import { handleWealthAgentApi } from '../server.js';

const root = new URL('../', import.meta.url);
const read = path => readFileSync(new URL(path, root), 'utf8');

const server = read('server.js');
const admin = read('report-admin.js');
const archiveSource = read('report-archive.js');
const client = read('js/market-agent.js');
const page = read('admin/report-records.html');
const gitignore = read('.gitignore');

/* ---------- 1. 接线 ---------- */

assert(server.includes('import { createReportArchive } from "./report-archive.js"'), 'server 必须引入归档模块');
assert(server.includes('import { createReportAdminApi } from "./report-admin.js"'), 'server 必须引入管理接口');
assert(server.includes('root: join(ROOT, "data", "report-archive")'), '归档目录必须落在 data/ 下（已 gitignore）');
assert(server.includes('if (await reportAdminApi(req, res, pathname)) return;'), '必须注册管理接口路由');
assert(
  server.includes('"/api/market-agent", marketFileChannel, reportArchive'),
  '市场专员接口必须拿到归档实例，否则永远不会有记录'
);
assert(/^\/?data\/$/m.test(gitignore), 'data/ 必须整目录进 .gitignore（客户正文不能进版本库）');

// 访客侧不能有任何列记录/看记录的入口
assert(!server.includes('"/api/market-agent/archive"'), '访客侧不得出现归档接口');
assert(!client.includes('/archive'), '前端不得调用任何归档列表接口');
assert(!client.includes('market-admin'), '访客脚本不得碰管理接口');

/* ---------- 2. 归档只记真报告 ---------- */

// 详细版：服务端手上有合并后的正文，直接落
assert(
  server.includes('const result = await agentService.composeSession(composeMatch[1], body, emit, trace);') &&
  server.includes('markdown: result.markdown'),
  '详细版必须在 /compose 成功后按服务端正文归档'
);
// 简版：按服务端实际吐出的文本累加，访客改不了
assert(server.includes('const archiveable = body.asReport === true;'), '简版必须靠 asReport 标记区分"出报告"和"追问"');
assert(
  server.includes('if (archiveable && event && event.type === "text" && typeof event.text === "string") captured += event.text;'),
  '简版必须按服务端实际输出的文本累加，不能信前端传来的正文'
);
assert(client.includes('payload.asReport = true;'), '简版生成那一轮必须带 asReport');
assert(client.includes('payload.reportMode = options.reportMode;'), '简版生成必须带模式代码（记录里要显示 A/B/C/D）');

// 追问不许进归档：askFollowUp 既不带 asReport 也不带 reportMode
const followUp = client.slice(client.indexOf('async function askFollowUp'), client.indexOf('async function askFollowUp') + 1400);
assert(followUp.includes('streamPrompt('), '追问必须走 streamPrompt');
assert(!/asReport:\s*true/.test(followUp), '追问绝不能带 asReport，否则问一句就多一条记录');

// 归档失败不能拖垮报告
assert(
  /catch \(error\) \{\s*console\.warn\("\[archive\] 记录失败/.test(server),
  '归档失败必须吞掉，不能影响正在返回的报告'
);

/* ---------- 3. 权限：没口令就看不到 ---------- */

assert(admin.includes('MARKET_ADMIN_PASSWORD'), '管理口令必须独立成一把（MARKET_ADMIN_PASSWORD）');
assert(admin.includes('MIN_PASSWORD_LENGTH = 8'), '管理口令必须有最短长度，避免形同虚设');
assert(admin.includes('.split("|")'), '支持用 | 分隔多个口令（免得上一个口令一改就把自己锁在外面）');
assert(
  /filter\(value => value\.length >= MIN_PASSWORD_LENGTH\)/.test(admin),
  '太短的口令必须被忽略，不能因为写了 | 就把弱口令放进来'
);
assert(admin.includes('ADMIN_NOT_CONFIGURED'), '未配置口令时必须明确报"未配置"，不得静默放开');
assert(admin.includes('ADMIN_AUTH_REQUIRED'), '未登录必须 401');
assert(admin.includes('HttpOnly') && admin.includes('SameSite=Strict'), '管理 cookie 必须 HttpOnly + SameSite=Strict');
assert(admin.includes('if (isSecureRequest(req)) attributes.push("Secure")'), 'HTTPS 下必须带 Secure');
assert(admin.includes('timingSafeEqual'), '口令比较必须定时安全，别用 === 比');
// 允许删单条（管理者要求），但不许有批量/清空/改写的口子
assert(!/method === "PUT"|method === "PATCH"/.test(admin), '管理接口不得提供修改');
assert(admin.includes('req.method === "DELETE"') && admin.includes('archive.remove'), '只提供单条删除');
assert(!/records\/all|clear|batchDelete|deleteAll/i.test(admin), '不得提供批量删除或清空');
assert(admin.includes('market-admin:login') && admin.includes('10, 15 * 60 * 1000'), '登录必须限流，防爆破');

// 页面本身不含数据，且明确要求口令
assert(page.includes('请输入管理口令'), '管理页必须先要口令');
assert(
  page.includes("var API = '/api/market-admin'") && page.includes("API + '/records'"),
  '管理页必须从受保护接口取数，而不是内嵌数据'
);
assert(!page.includes('markdown"'), '页面不得内嵌任何报告正文');
assert(page.includes('/js/report-preview.js'), '管理页必须复用访客侧同一套渲染，别两种排版');
assert(page.includes('noindex'), '管理页不得被搜索引擎收录');

// 保留策略（管理者 2026-12 决定）：永久保留 + 可手动删单条
assert(!page.includes('24 小时'), '管理页不该再说 24 小时自动清（已改为永久保留）');
assert(page.includes('不会自动清'), '要明确告诉管理员记录不会被自动清掉');
assert(page.includes('data-remove'), '每条记录要有删除入口');
assert(page.includes('window.confirm('), '删除前必须二次确认，误触不能直接删');
assert(page.includes("method: 'DELETE'"), '删除必须走 DELETE 接口');
assert(page.includes("API + '/export'"), '页面要有导出入口（重新发布会换实例，发布前得留档）');
assert(!/清空全部|批量删除/.test(page), '页面不提供清空/批量删除');

/* ---------- 4. 归档真实行为 ---------- */

const tmp = mkdtempSync(join(tmpdir(), 'mgc-archive-'));
try {
  const store = createReportArchive({ root: tmp, maxAgeMs: 1500, maxEntries: 5, log: { warn() {} } });

  assert.equal(await store.record({ markdown: '   ' }), null, '空正文不记');
  assert.equal((await store.list()).length, 0, '空正文后索引仍为空');

  const first = await store.record({
    markdown: '# 圣得西 · 详细版\n\n| 指标 | 数值 |\n| --- | --- |\n| 投资额 | 3,000 万 |\n',
    mode: 'C',
    modeLabel: 'C 模式 · 非上市公司 详细版',
    company: '圣得西',
    durationMs: 421000,
    visitor: 'a1b2c3d4',
    traceId: 'dw-test-1'
  });
  assert(first && /^\d{13}-[a-z0-9]{8}$/.test(first.id), '记录号格式必须固定，方便路由校验');
  assert.equal(first.chars > 0, true, '字数要自动统计');
  assert.equal(first.tables, 1, '没传表数时自己从正文数一遍（管理员看到的信息才完整）');

  const second = await store.record({ markdown: '# 第二份\n\n正文', mode: 'B', company: '测试B' });
  const listed = await store.list();
  assert.equal(listed.length, 2, '两条都该在列表里');
  assert.equal(listed[0].id, second.id, '列表必须按时间倒序（最新的在最前）');

  const detail = await store.read(first.id);
  assert(detail && detail.markdown.includes('圣得西'), '必须能取回正文');
  assert.equal(detail.modeLabel, 'C 模式 · 非上市公司 详细版', '模式中文名要跟着记录走');

  // 目录穿越 / 乱传 id：一律 null，不许读到别的文件
  assert.equal(await store.read('../../etc/passwd'), null, '非法 id 必须拒绝');
  assert.equal(await store.read('123-abc'), null, '格式不符的 id 必须拒绝');

  // 默认永久保留：过了多久都不许自己消失
  const permanent = createReportArchive({ root: join(tmp, 'keep'), log: { warn() {} } });
  const kept = await permanent.record({ markdown: '# 长期留存\n\n正文', mode: 'A', company: '长期' });
  await permanent.purge();
  assert.equal((await permanent.list()).length, 1, '默认永久保留，purge 不得按时间删记录');
  assert(readdirSync(join(tmp, 'keep')).includes(`${kept.id}.md`), '永久保留的正文文件必须还在');
  assert.equal(permanent.maxAgeMs, 0, 'maxAgeMs=0 表示不按时间清理');

  // 手动删除：正文和索引一起删，重复删返回 false
  assert.equal(await permanent.remove(kept.id), true, '手动删除应成功');
  assert.equal((await permanent.list()).length, 0, '删完列表里不该还有它');
  assert(!readdirSync(join(tmp, 'keep')).includes(`${kept.id}.md`), '正文文件必须一起删掉');
  assert.equal(await permanent.remove(kept.id), false, '重复删除应返回 false，不能装作成功');
  assert.equal(await permanent.remove('../../etc/passwd'), false, '非法 id 不许删任何东西');

  // 配了保留期的实例才按时间清
  await new Promise(resolve => setTimeout(resolve, 1700));
  const purged = await store.purge();
  assert.equal(purged.removed >= 2, true, '配了保留期时过期记录必须被清掉');
  assert.equal((await store.list()).length, 0, '清理后列表必须为空');
  const leftOver = readdirSync(tmp).filter(name => name.endsWith('.md'));
  assert.equal(leftOver.length, 0, '过期正文文件必须真的删掉，不能只从索引里摘掉');

  // 孤儿正文（进程崩溃只写了正文没写索引）也要清
  writeFileSync(join(tmp, `${Date.now()}-deadbeef.md`), '# 孤儿', 'utf8');
  const orphanSweep = await store.purge();
  assert.equal(orphanSweep.removed >= 1, true, '孤儿正文必须被清掉');
  assert.equal(readdirSync(tmp).filter(name => name.endsWith('.md')).length, 0, '孤儿清理后目录里不该再有正文');

  // 条数封顶
  const capped = createReportArchive({ root: join(tmp, 'cap'), maxEntries: 3, log: { warn() {} } });
  for (let index = 0; index < 5; index += 1) {
    await capped.record({ markdown: `# 第 ${index} 份\n\n正文`, mode: 'A' });
  }
  assert.equal((await capped.list()).length, 3, '超过上限只留最近 N 条，防刷');
  assert.equal(readdirSync(join(tmp, 'cap')).filter(name => name.endsWith('.md')).length, 3, '被挤掉的正文也要删');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

/* ---------- 5. 管理接口真实行为（假 req/res 走一遍） ---------- */

function makeRequest({ method = 'GET', cookie = '', body = {} } = {}) {
  return { method, headers: cookie ? { cookie, origin: 'http://localhost', host: 'localhost' } : {}, body };
}

function makeResponse() {
  const res = {
    statusCode: 0,
    payload: null,
    headers: {},
    chunks: [],
    writableEnded: false,
    setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    // 导出接口直接写原始响应（附件下载），这里也要能接住
    writeHead(status) { this.statusCode = status; },
    write(chunk) { this.chunks.push(String(chunk)); },
    end(chunk) {
      if (chunk) this.chunks.push(String(chunk));
      this.writableEnded = true;
      if (this.payload === null) this.payload = this.chunks.join('');
    }
  };
  return res;
}

function makeHarness(env) {
  const sendJson = (res, statusCode, payload) => {
    res.statusCode = statusCode;
    res.payload = payload;
  };
  const api = createReportAdminApi({
    archive: {
      maxAgeMs: 0,  // 永久保留（管理者要求）
      list: async () => [{ id: '1700000000000-abcdef12', ts: Date.now(), company: '圣得西', mode: 'C' }],
      remove: async id => id === '1700000000000-abcdef12',
      read: async id => (id === '1700000000000-abcdef12'
        ? { id, ts: Date.now(), company: '圣得西', mode: 'C', markdown: '# 正文\n\n一句话。' }
        : null)
    },
    sendJson,
    readJsonBody: async req => req.body || {},
    assertWithinRateLimit: (req, scope, limit) => {
      counters[scope] = (counters[scope] || 0) + 1;
      if (counters[scope] > limit) throw Object.assign(new Error('请求过于频繁，请稍后再试。'), { statusCode: 429, code: 'RATE_LIMITED' });
    },
    isSameOrigin: () => true,
    env
  });
  const counters = {};
  return { api, counters };
}

const configuredEnv = { MARKET_ADMIN_PASSWORD: 'admin-pass-2026' };

// 未配置：明确 503，绝不放开
{
  const { api } = makeHarness({});
  const res = makeResponse();
  assert.equal(await api(makeRequest(), res, '/api/market-admin/records'), true, '必须接管 /api/market-admin 前缀');
  assert.equal(res.statusCode, 503, '未配置口令时列表必须 503');
  assert.equal(res.payload.error.code, 'ADMIN_NOT_CONFIGURED', '错误码要说清是没配置');

  const loginRes = makeResponse();
  await api(makeRequest({ method: 'POST', body: { password: '' } }), loginRes, '/api/market-admin/login');
  assert.equal(loginRes.statusCode, 503, '未配置口令时登录也必须 503');
}

// 已配置：错口令 401、对口令发 cookie、带 cookie 才能读
{
  const { api } = makeHarness(configuredEnv);
  const wrong = makeResponse();
  await api(makeRequest({ method: 'POST', body: { password: 'nope' } }), wrong, '/api/market-admin/login');
  assert.equal(wrong.statusCode, 401, '错口令必须 401');
  assert(!wrong.headers['set-cookie'], '错口令不得发 cookie');

  const ok = makeResponse();
  await api(makeRequest({ method: 'POST', body: { password: 'admin-pass-2026' } }), ok, '/api/market-admin/login');
  assert.equal(ok.statusCode, 200, '正确口令应放行');
  const cookie = String(ok.headers['set-cookie'] || '').split(';')[0];
  assert(/^dw_admin=\d+\./.test(cookie), 'cookie 必须是 过期时间.签名 的形式');

  const noCookie = makeResponse();
  await api(makeRequest(), noCookie, '/api/market-admin/records');
  assert.equal(noCookie.statusCode, 401, '没 cookie 时列表必须 401');

  const withCookie = makeResponse();
  await api(makeRequest({ cookie }), withCookie, '/api/market-admin/records');
  assert.equal(withCookie.statusCode, 200, '带 cookie 才给数据');
  assert.equal(withCookie.payload.records.length, 1, '应返回归档里的记录');
  assert.equal(withCookie.payload.permanent, true, '默认永久保留，要告诉管理员');
  assert.equal(withCookie.payload.retentionHours, null, '永久保留时不该再报一个假的保留小时数');

  const detailRes = makeResponse();
  await api(makeRequest({ cookie }), detailRes, '/api/market-admin/records/1700000000000-abcdef12');
  assert.equal(detailRes.statusCode, 200, '带 cookie 能看单条正文');
  assert(detailRes.payload.record.markdown.includes('一句话'), '单条要带正文');

  const missing = makeResponse();
  await api(makeRequest({ cookie }), missing, '/api/market-admin/records/1700000000000-deadbeef');
  assert.equal(missing.statusCode, 404, '不存在的记录 404，别回空对象让人以为还有');

  // 导出：发布前留档用，必须带口令
  const exportAnon = makeResponse();
  await api(makeRequest(), exportAnon, '/api/market-admin/export');
  assert.equal(exportAnon.statusCode, 401, '没登录不许导出');

  const exportOk = makeResponse();
  await api(makeRequest({ cookie }), exportOk, '/api/market-admin/export');
  assert.equal(exportOk.statusCode, 200, '带口令可以导出');
  assert(exportOk.payload && exportOk.payload.includes('一句话'), '导出的文件里要真的带正文');

  // 手动删除：必须带口令，删不掉要如实说
  const deleteAnon = makeResponse();
  await api(makeRequest({ method: 'DELETE' }), deleteAnon, '/api/market-admin/records/1700000000000-abcdef12');
  assert.equal(deleteAnon.statusCode, 401, '没登录不许删');

  const deleteOk = makeResponse();
  await api(makeRequest({ method: 'DELETE', cookie }), deleteOk, '/api/market-admin/records/1700000000000-abcdef12');
  assert.equal(deleteOk.statusCode, 200, '带口令应能删单条');
  assert.equal(deleteOk.payload.id, '1700000000000-abcdef12', '返回被删的 id 便于前端对账');

  const deleteMissing = makeResponse();
  await api(makeRequest({ method: 'DELETE', cookie }), deleteMissing, '/api/market-admin/records/1700000000000-deadbeef');
  assert.equal(deleteMissing.statusCode, 404, '删不存在的要 404，不能装作删了');

  // 伪造签名不行
  const forged = makeResponse();
  await api(makeRequest({ cookie: `dw_admin=${Date.now() + 100000}.forgedsignature` }), forged, '/api/market-admin/records');
  assert.equal(forged.statusCode, 401, '伪造签名必须 401');

  // 过期 cookie 不行
  const expired = makeResponse();
  await api(makeRequest({ cookie: 'dw_admin=1000000000000.whatever' }), expired, '/api/market-admin/records');
  assert.equal(expired.statusCode, 401, '过期 cookie 必须 401');

    // 多口令：a|b 两个都能进（他前后给过两个值）
  {
    const multi = makeHarness({ MARKET_ADMIN_PASSWORD: 'admin-pass-2026|another-pass-2026' });
    const firstPwd = makeResponse();
    await multi.api(makeRequest({ method: 'POST', body: { password: 'admin-pass-2026' } }), firstPwd, '/api/market-admin/login');
    assert.equal(firstPwd.statusCode, 200, '第一个口令要能用');
    const secondPwd = makeResponse();
    await multi.api(makeRequest({ method: 'POST', body: { password: 'another-pass-2026' } }), secondPwd, '/api/market-admin/login');
    assert.equal(secondPwd.statusCode, 200, '第二个口令也要能用');
    const thirdPwd = makeResponse();
    await multi.api(makeRequest({ method: 'POST', body: { password: 'not-in-list-2026' } }), thirdPwd, '/api/market-admin/login');
    assert.equal(thirdPwd.statusCode, 401, '不在列表里的口令必须拒绝');
  }

  // 只有弱口令时等于没配
  {
    const weak = makeHarness({ MARKET_ADMIN_PASSWORD: 'abc|123' });
    const weakRes = makeResponse();
    await weak.api(makeRequest(), weakRes, '/api/market-admin/records');
    assert.equal(weakRes.statusCode, 503, '全是短口令时必须当"未配置"处理，不能放行');
  }

  // 改口令后旧 cookie 全失效
  const rotated = makeHarness({ MARKET_ADMIN_PASSWORD: 'another-pass-2026' });
  const stale = makeResponse();
  await rotated.api(makeRequest({ cookie }), stale, '/api/market-admin/records');
  assert.equal(stale.statusCode, 401, '换口令后旧 cookie 必须失效');

  // 限流真的会拦
  let limited = 0;
  for (let index = 0; index < 12; index += 1) {
    const attempt = makeResponse();
    await api(makeRequest({ method: 'POST', body: { password: 'nope' } }), attempt, '/api/market-admin/login');
    if (attempt.statusCode === 429) limited += 1;
  }
  assert(limited > 0, '连续试错必须触发限流');

  // 退出后 cookie 立刻作废
  const logout = makeResponse();
  await api(makeRequest({ method: 'POST', cookie }), logout, '/api/market-admin/logout');
  assert(/Max-Age=0/.test(String(logout.headers['set-cookie'] || '')), '退出必须清掉 cookie');
}

// 非本前缀一律不接管
{
  const { api } = makeHarness({});
  assert.equal(await api(makeRequest(), makeResponse(), '/api/market-agent/status'), false, '不得抢占别的接口');
}

/* ---------- 6. 不落多余的个人信息 ---------- */

assert(archiveSource.includes('visitor'), '归档要能分清是不是同一个人');
assert(
  server.includes('createHash("sha256").update(clientAddress(req)).digest("hex").slice(0, 8)'),
  '访客标识只存 IP 指纹，不存原始 IP'
);
assert(!archiveSource.includes('ip:'), '归档不得直接存原始 IP 字段');
assert((server.match(/archive\.record\(/g) || []).length === 1, '归档只允许走 archiveReport 一个入口，别到处写');

/* ---------- 7. 服务端钩子：只归档"真出报告"的那一轮 ---------- */

function fakePromptRequest(body) {
  const req = Readable.from([Buffer.from(JSON.stringify(body), 'utf8')]);
  req.method = 'POST';
  req.headers = { origin: 'http://localhost', host: 'localhost', 'content-type': 'application/json' };
  req.socket = { remoteAddress: '203.0.113.9' };
  req.url = '/api/market-agent/session/abcdef/prompt';
  return req;
}

function fakeStreamResponse() {
  return {
    chunks: [],
    writableEnded: false,
    destroyed: false,
    statusCode: 0,
    headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status) { this.statusCode = status; },
    write(chunk) { this.chunks.push(String(chunk)); },
    end() { this.writableEnded = true; }
  };
}

// 默认的 diagnostics 会把 trace 打到 stdout，测试里静音
const silentDiagnostics = {
  start: operation => ({
    traceId: 'dw-test-0000',
    event() {},
    finish: () => ({ operation, events: [] }),
    fail: () => ({ operation, events: [] }),
    snapshot: () => ({})
  })
};

{
  const captured = [];
  const archive = {
    maxAgeMs: 0,
    record: async entry => { captured.push(entry); },
    list: async () => [],
    read: async () => null,
    remove: async () => false
  };
  const agentService = {
    status: () => ({}),
    prompt: async (sessionId, text, emit) => {
      emit({ type: 'text', text: '# 非上市公司 详细版\n\n正文一句话。' });
      return { stopReason: 'end_turn' };
    }
  };
  const fileChannel = {
    readManifest: async () => ({ files: [{ kind: 'image', name: '封面.png' }, { kind: 'report', name: '圣得西-底稿.docx' }] })
  };

  // 出报告那一轮：归档一份，公司名取底稿文件名（不是让访客自己填）
  const reportRes = fakeStreamResponse();
  const handled = await handleWealthAgentApi(
    fakePromptRequest({ prompt: '按 C 模式出报告', asReport: true, reportMode: 'C' }),
    reportRes,
    '/api/market-agent/session/abcdef/prompt',
    agentService,
    silentDiagnostics,
    '/api/market-agent',
    fileChannel,
    archive
  );
  assert.equal(handled, true, '必须接管 /prompt 路由');
  assert.equal(captured.length, 1, 'asReport 那一轮必须刚好归档一份');
  assert.equal(captured[0].mode, 'C', '记录里要带模式代码');
  assert.equal(captured[0].modeLabel, 'C 模式 · 非上市公司 详细版', '记录里要带模式中文名');
  assert.equal(captured[0].company, '圣得西-底稿', '公司名取底稿文件名，去掉扩展名');
  assert(captured[0].markdown.includes('正文一句话'), '归档的必须是服务端真实吐出的正文');
  assert.equal(captured[0].visitor.length, 8, '访客标识只留 8 位指纹');
  assert(!/^[\d.]+$/.test(captured[0].visitor), '不得把原始 IP 直接写进记录');

  // 追问那一轮：绝不归档
  const followRes = fakeStreamResponse();
  await handleWealthAgentApi(
    fakePromptRequest({ prompt: '这段话什么意思？' }),
    followRes,
    '/api/market-agent/session/abcdef/prompt',
    agentService,
    silentDiagnostics,
    '/api/market-agent',
    fileChannel,
    archive
  );
  assert.equal(captured.length, 1, '追问不得产生新记录');

  // 归档写盘失败：报告照常返回
  const brokenRes = fakeStreamResponse();
  const originalWarn = console.warn;
  console.warn = () => {};
  await handleWealthAgentApi(
    fakePromptRequest({ prompt: '再来一份', asReport: true, reportMode: 'A' }),
    brokenRes,
    '/api/market-agent/session/abcdef/prompt',
    agentService,
    silentDiagnostics,
    '/api/market-agent',
    fileChannel,
    { maxAgeMs: 0, record: async () => { throw new Error('disk full'); }, list: async () => [], read: async () => null, remove: async () => false }
  );
  console.warn = originalWarn;
  assert(brokenRes.writableEnded, '归档失败也必须正常收尾，不能让访客卡住');
  assert(brokenRes.chunks.join('').includes('"type":"done"'), '归档失败也要下发 done，前端才知道结束');
}

console.log('PASS report-admin（管理者看得到、访客看不到、永久保留但能手动删）');

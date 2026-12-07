/* 梦工场市场专员 · WorkBuddy 会话客户端 + 视图切换 */
(function () {
  'use strict';

  const API = '/api/market-agent';
  /* 两条独立通道，各绑一个 WorkBuddy 专家，互不干扰：
     - API：精修 / 转换（研报精修师），把访客上传的底稿按章节精修成成品；
     - RESEARCH_API：研究标的 / 深度报告（投研报告助手），按行业路由到对应报告技能。
     以前两者共用一个后端通道，导致"给一个标的"也会落到精修专家身上，
     40 秒吐一段结论速览而不是八章框架，所以在这里彻底分开。
     以后要再加一类专家，仿照这里加一个常量 + 服务端 AGENT_CHANNELS 加一条即可。 */
  const RESEARCH_API = '/api/research-agent';
  /* 会话一旦建立就锁定通道：同一次对话里的追问、导出都跟着这个会话走，
     不允许中途串到另一个专家身上（两个专家的运行时互不相通）。 */
  let activeApiBase = API;
  const page = document.getElementById('page-value');
  const authView = document.getElementById('market-agent-auth-view');
  const webView = document.getElementById('market-agent-websdk-view');

  const state = {
    configured: false,
    mode: 'live',
    sessionId: '',
    busy: false,
    latestTraceId: '',
    exportVersion: '',
    // 文件通道：同一会话内已上传到服务端的附件，追问时不再重复上传。
    uploadedKeys: [],
    fileManifest: null,
    pendingReportType: '',
    pendingReportVersion: '',
    pendingExportFormat: '',
    // 分章生成后的全文体检结果（章数、表格数、红线命中、问题清单），导出前提示用
    composedInspection: null,
    // 从预览里选中的原文，发问时作为引用带上；发完即清，不影响报告本身
    quote: '',
    reportVersion: '',
    reportMode: '',
    // 「研究标的」页选择的报告类型：general=通用深度 / tech=科技公司 / drug=创新药
    researchType: 'general',
    researchCompany: '',
    researchCode: ''
  };

  // 本次会话里每轮成功的回答都会累积到这里，用于导出详细版 / 简版。
  const reportRounds = [];

  // 每次从「进入市场专员」入口点击进来，都强制回到账号密码封面，
  // 与「狠值投资系统」内存 token（关闭即失效、重新进入需重新登录）的体验保持一致。
  // 只在本次页面会话内生效；登录成功后的整页刷新会重置该标志，避免死循环。
  let requireFreshLogin = false;

  const get = id => document.getElementById(id);

  // 最近转换记录：只存在访客自己的浏览器里，24 小时后自动清理。
  // 服务器不存正文——同一个官网上不同来人互不相见，客户底稿也不会长期留痕。
  const RECORDS_KEY = 'mgc-market-report-records-v1';
  const RECORD_TTL_MS = 24 * 60 * 60 * 1000;
  const RECORD_MAX = 5;
  const RECORD_MAX_CHARS = 200000;

  function readRecords() {
    try {
      const raw = localStorage.getItem(RECORDS_KEY);
      if (!raw) return [];
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return [];
      const now = Date.now();
      return list.filter(item => item && item.ts && now - item.ts < RECORD_TTL_MS);
    } catch (error) {
      return [];
    }
  }

  function writeRecords(list) {
    try {
      localStorage.setItem(RECORDS_KEY, JSON.stringify(list.slice(0, RECORD_MAX)));
    } catch (error) {
      // 浏览器禁用存储、或配额满：静默降级，绝不影响出报告
    }
  }

  function purgeRecords() {
    const fresh = readRecords();
    writeRecords(fresh);
    return fresh;
  }

  function agoText(ts) {
    const minutes = Math.max(0, Math.round((Date.now() - ts) / 60000));
    if (minutes < 1) return '刚刚';
    if (minutes < 60) return `${minutes} 分钟前`;
    return `${Math.round(minutes / 60)} 小时前`;
  }

  function saveRecord(mode, markdown) {
    const text = String(markdown || '').trim();
    if (!text) return;
    const company = (get('market-agent-company')?.value || '').trim() || '未命名公司';
    const api = typeof window.MGCReportPreview === 'object' && window.MGCReportPreview ? window.MGCReportPreview : null;
    const record = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      ts: Date.now(),
      company: company.slice(0, 40),
      label: mode?.label || '报告',
      version: mode?.version || 'full',
      chars: api ? api.countChars(text) : text.length,
      markdown: text.length > RECORD_MAX_CHARS ? text.slice(0, RECORD_MAX_CHARS) : text
    };
    writeRecords([record, ...readRecords()].slice(0, RECORD_MAX));
    renderRecords();
  }

  function downloadRecord(record) {
    const stamp = new Date(record.ts).toISOString().slice(0, 10);
    const name = `梦工场-${record.company}-${stamp}.md`.replace(/[\\/:*?"<>|]/g, '_');
    const blob = new Blob([record.markdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = name;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function toggleRecordPreview(row, record) {
    const existing = row.querySelector('.market-hub-record-preview');
    if (existing) {
      existing.remove();
      return;
    }
    const panel = document.createElement('div');
    panel.className = 'market-hub-record-preview';
    const api = typeof window.MGCReportPreview === 'object' && window.MGCReportPreview ? window.MGCReportPreview : null;
    if (api) panel.innerHTML = api.toHTML(record.markdown);
    else panel.textContent = record.markdown;
    row.append(panel);
  }

  function renderRecords() {
    const box = get('market-agent-records');
    const list = get('market-agent-records-list');
    if (!box || !list) return;
    const records = purgeRecords();
    list.textContent = '';
    box.hidden = records.length === 0;
    if (!records.length) return;
    for (const record of records) {
      const row = document.createElement('div');
      row.className = 'market-hub-record';

      const info = document.createElement('div');
      info.className = 'market-hub-record-info';
      const name = document.createElement('strong');
      name.textContent = record.company;
      const meta = document.createElement('span');
      meta.textContent = `${record.label} · ${record.chars.toLocaleString('zh-CN')} 字 · ${agoText(record.ts)}`;
      info.append(name, meta);

      const actions = document.createElement('div');
      actions.className = 'market-hub-record-actions';

      const view = document.createElement('button');
      view.type = 'button';
      view.textContent = '预览';
      view.addEventListener('click', () => toggleRecordPreview(row, record));

      const save = document.createElement('button');
      save.type = 'button';
      save.textContent = '下载 .md';
      save.addEventListener('click', () => downloadRecord(record));

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'is-danger';
      remove.textContent = '删除';
      remove.addEventListener('click', () => {
        writeRecords(readRecords().filter(item => item.id !== record.id));
        renderRecords();
      });

      actions.append(view, save, remove);
      row.append(info, actions);
      list.append(row);
    }
  }

  // 两种报告润览的初始研究指令（进入会话后自动发送）
  const REPORT_PRESETS = Object.freeze({
    listed: {
      label: '上市公司报告润览',
      prompt: [
        '请按「上市公司报告润览」口径展开研究。',
        '研究范围：A 股、港股、美股等公开上市公司，以公开财报、公告、招股书与权威数据源为依据。',
        '请输出结构化研究底稿：公司与行业概览、商业模式、财务质量与关键指标、估值与同业对比、核心风险与证据缺口、下一步深研任务清单。',
        '请先说明需要我补充的标的名称、股票代码、关注期间与重点问题，再开始分析；不要臆造数据，关键结论需标注来源口径。'
      ].join('\n')
    },
    unlisted: {
      label: '非上市公司报告润览',
      prompt: [
        '请按「非上市公司报告润览」口径展开研究。',
        '研究范围：非上市企业及一级市场标的，以公开信息、行业研究、工商与可核验材料为依据；财务数据可能不完整，请明确标注信息边界与假设。',
        '请输出结构化研究底稿：公司与赛道概览、商业模式与收入结构、股权与治理、财务与成长性、竞争壁垒与关键风险、证据缺口与尽调任务清单。',
        '请先说明需要我补充的企业名称、所属行业、发展阶段、可获得的资料与重点问题，再开始分析；不要臆造数据。'
      ].join('\n')
    }
  });

  // 四种直达模式对应专家包里的 A/B/C/D 路由。用户只需选模块 + 版本，
  // 脚本负责拼成专家能识别的模式指令，避免让访客记专业术语。
  const REPORT_MODES = Object.freeze({
    'listed-full': {
      code: 'A', label: '上市公司 · 详细版', version: 'full',
      prompt: [
        '请按专家包的 A 模式（上市公司详细版）处理本次上传的报告底稿。',
        '保留股价、市值、估值倍数、评级等上市口径字段，只去 AI 腔与生产痕迹，不删除论证链。',
        '输出完整章节：公司与行业概览、商业模式、财务质量与关键指标、估值与同业对比、核心风险与证据缺口、下一步深研任务清单。',
        '不要臆造数据；原文没有的数字与引用不得新增，关键结论需说明来源口径。'
      ].join('\n')
    },
    'listed-brief': {
      code: 'B', label: '上市公司 · 简版', version: 'brief',
      prompt: [
        '请按专家包的 B 模式（上市公司简版）处理本次上传的报告底稿。',
        '保留上市核心字段与估值表，压缩重复论证，但六章骨架与证据链不能断。',
        '只留结论与关键要点，内容要一眼看懂；不新增原文没有的数字、引用或评级。',
        '直接输出可交付正文，不要解释转换过程。'
      ].join('\n')
    },
    'unlisted-full': {
      code: 'C', label: '非上市公司 · 详细版', version: 'full',
      prompt: [
        '请按专家包的 C 模式（非上市公司详细版）处理本次上传的报告底稿。',
        '清除股价、市值、目标价、上涨空间、仓位等上市专属字段，改写为非上市语境；缺数据统一收敛为「待核 / 暂无法测算」。',
        '保留完整章节与论证链：公司与赛道概览、商业模式与收入结构、股权与治理、财务与成长性、竞争壁垒与关键风险、证据缺口与尽调清单。',
        '不给买卖指令；不得新增原文没有的数字与引用。'
      ].join('\n')
    },
    'unlisted-brief': {
      code: 'D', label: '非上市公司 · 简版', version: 'brief',
      prompt: [
        '请按专家包的 D 模式（非上市公司简版）处理本次上传的报告底稿。',
        '只留六章骨架与必要附录，压缩到结论与关键要点；招牌方法论术语必须原样保留，正文说人话。',
        '清除上市字段与买卖指令，缺数据用「待核 / 暂无法测算」；新增数字与新增引用必须为 0。',
        '直接输出可交付正文，不要解释转换过程。'
      ].join('\n')
    }
  });

  const MODE_VERSION_LABEL = Object.freeze({
    A: '上市 · 详细版',
    B: '上市 · 简版',
    C: '非上市 · 详细版',
    D: '非上市 · 简版'
  });

  // 「研究标的」页三种报告类型：对应三个专家技能口径，跑报告时拼进提示词让智能体走对应框架。
  const RESEARCH_TYPES = Object.freeze({
    general: {
      label: '通用深度报告',
      prompt: [
        '请按梦工场「通用深度报告」口径展开研究，走经典/现代狠值六章框架。',
        '适用：非科技、非医药的深度价值标的；若标的实际属于科技或创新药，请提示改用对应专用报告类型。'
      ].join('\n')
    },
    tech: {
      label: '科技公司深度报告',
      prompt: [
        '请按梦工场「科技公司深度报告」口径展开研究，走科技公司八章框架（禁止 rNPV）。',
        '适用：A 股/港股/美股科技股，覆盖业务与技术壁垒、景气度、估值与同业对比。'
      ].join('\n')
    },
    drug: {
      label: '创新药深度报告',
      prompt: [
        '请按梦工场「创新药深度报告」口径展开研究，覆盖管线竞争力、biotech/big pharma 估值。',
        '数据以公开财报、公告、招股书与已接入数据源（万得/进门投研等）为准；',
        '管线与临床等医药专有数据若暂不可得，请明确标注「待核」或说明信息边界，绝不编造。'
      ].join('\n')
    }
  });

  /* ---------------- 视图切换 ---------------- */

  function ensureValuePage() {
    if (page && !page.classList.contains('active') && typeof window.navigateTo === 'function') {
      window.navigateTo('value', { skipHistory: true, scroll: false, preserveValueView: true });
    }
  }

  function setHistory(options) {
    if (!options || (!options.pushHistory && !options.replaceHistory)) return;
    const stateObj = { page: 'value', valueView: options.view || 'intro' };
    const hash = options.view === 'market-agent' ? '#market-agent' : '#value';
    try {
      if (options.replaceHistory) window.history.replaceState(stateObj, '', hash);
      else window.history.pushState(stateObj, '', hash);
    } catch (error) {
      window.location.hash = hash;
    }
  }

  function clearAllValueViews() {
    if (!page) return;
    page.classList.remove('value-agent-active', 'value-agent-auth-active', 'market-agent-auth-active', 'market-agent-active');
  }

  // 授权状态以服务端注入的 bootstrap 为准：未登录用户不会收到该 grant，
  // 因此点击入口应始终先看到账号密码封面。静态预览（无 bootstrap）也按未登录处理。
  function isAuthorized() {
    // 从入口进入时强制要求重新验证，忽略服务端注入的既有授权。
    if (requireFreshLogin) return false;
    const bootstrap = window.DREAMWORKS_STRATEGY_AUTH;
    if (bootstrap && bootstrap.grants && typeof bootstrap.grants.market === 'boolean') {
      return bootstrap.grants.market;
    }
    return false;
  }

  // 入口点击专用：每次都要求重新验证账号密码。
  // 关键点：已登录时服务端返回的 HTML 里并没有登录封面 DOM（保护块被移除），
  // 单纯用前端标志切换 class 会导致"隐藏了介绍页、又没有封面"的白屏。
  // 因此这里先撤销授权，再整页刷新，让服务端重新渲染出登录封面 DOM。
  async function marketEnterFromEntry(options) {
    options = options || {};
    try {
      await fetch('/api/strategy-auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ scope: 'market' })
      });
    } catch (error) {
      // 登出请求失败也继续刷新；服务端若仍判定已登录，会进入会话面板而非封面。
    }
    // 带上 #market-agent hash 刷新，路由会自动打开市场专员的登录封面。
    try {
      window.history.replaceState({ page: 'value', valueView: 'market-agent' }, '', '#market-agent');
    } catch (error) {
      window.location.hash = 'market-agent';
    }
    window.location.reload();
  }

  /* 第一层：两个窗口（确定性狠值报告 / 战略定位报告）。
   * hub 与 launch 互斥显示——进市场专员先看到选择页，选了才进模块流程。
   * 战略定位尚未重做，点了落在占位页，不做假功能。 */
  function marketShowHub(options) {
    options = options || {};
    const research = get('market-agent-research');
    const hub = get('market-agent-hub');
    const launch = get('market-agent-launch');
    const coming = get('market-agent-strategy-coming');
    const consoleEl = get('market-agent-console');
    // 登录后第一屏是「选择要做的报告」页（两个窗口：确定性狠值 / 战略定位）。
    if (research) research.hidden = true;
    if (hub) hub.hidden = false;
    if (launch) launch.hidden = true;
    if (coming) coming.hidden = true;
    if (consoleEl) consoleEl.hidden = true;
    composeProgress().reset();
    showFollowUps(false);
    /* 回到选择页等同于放弃当前这轮选择：清掉模块/版本的选中态与版本步骤，
       否则再次进入时会看到上次的高亮残留。 */
    state.pendingReportType = '';
    state.pendingReportVersion = '';
    state.pendingExportFormat = '';
    state.composedInspection = null;
    document.querySelectorAll('[data-market-report], [data-market-version]').forEach(button => {
      button.classList.remove('is-selected');
    });
    const versionStep = get('market-agent-version-step');
    if (versionStep) versionStep.hidden = true;
    renderRecords();
    if (options.scroll !== false && hub) hub.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  /* 转换窗口：从「研究标的」页点「进入转换窗口」进入，显示上市/非上市 × 详版/简版。 */
  function marketShowConvert() {
    const research = get('market-agent-research');
    const hub = get('market-agent-hub');
    const launch = get('market-agent-launch');
    const coming = get('market-agent-strategy-coming');
    if (research) research.hidden = true;
    if (hub) hub.hidden = true;
    if (launch) launch.hidden = false;
    if (coming) coming.hidden = true;
    renderRecords();
    if (launch) launch.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  /* 「研究标的」页：从选择页或转换窗口返回时，只显示研究标的页，其余隐藏。 */
  function marketShowResearch(options) {
    options = options || {};
    const research = get('market-agent-research');
    const hub = get('market-agent-hub');
    const launch = get('market-agent-launch');
    const coming = get('market-agent-strategy-coming');
    if (research) research.hidden = false;
    if (hub) hub.hidden = true;
    if (launch) launch.hidden = true;
    if (coming) coming.hidden = true;
    if (options.scroll !== false && research) research.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  /* ---------------- 研究标的页：选类型 + 填企业 → 连智能体跑报告 ---------------- */

  function selectResearchType(type) {
    if (!RESEARCH_TYPES[type]) return;
    state.researchType = type;
    document.querySelectorAll('[data-research-type]').forEach(button => {
      button.classList.toggle('is-selected', button.dataset.researchType === type);
    });
    syncResearchRunState();
  }

  function syncResearchRunState() {
    const run = get('market-research-run');
    if (run) run.disabled = state.busy;
  }

  function researchFeedback(text, isError) {
    const el = get('market-research-feedback');
    if (!el) return;
    el.textContent = text || '';
    el.style.color = isError ? '#e7b7a8' : '#a9bcd0';
  }

  async function runResearchReport() {
    if (state.busy) return;
    const company = (get('market-research-company')?.value || '').trim();
    const code = (get('market-research-code')?.value || '').trim();
    const type = RESEARCH_TYPES[state.researchType];
    if (!company) {
      researchFeedback('请先填写企业名称，再跑报告。', true);
      get('market-research-company')?.focus();
      return;
    }
    if (!type) {
      researchFeedback('请先选择报告类型。', true);
      return;
    }
    state.researchCompany = company;
    state.researchCode = code;
    researchFeedback('');

    // 1) 创建会话（研究标的专用 context，不走上市/非上市模块那套）
    setBusy(true, '正在建立运行环境…');
    try {
      const response = await fetch(`${RESEARCH_API}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          consent: true,
          context: {
            schemaVersion: 'dreamworks-market-agent-v2',
            generatedAt: new Date().toISOString(),
            purpose: `梦工场市场专员 · 研究标的 · ${type.label}`,
            researchType: state.researchType,
            researchCompany: company,
            researchCode: code,
            privacy: { namesRemoved: true, directIdentityFieldsIncluded: false }
          }
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error?.message || '无法创建研究会话。');
      }
      recordDiagnostic(payload.diagnostic, payload.traceId);
      activeApiBase = RESEARCH_API;
      state.sessionId = payload.sessionId;
      state.mode = payload.mode || state.mode;
      state.reportType = '';
      state.reportVersion = '';
      state.reportMode = '';
      state.exportVersion = '';
      attachedFiles.length = 0;
      reportUploadedOnce = false;
      state.uploadedKeys = [];
      state.fileManifest = null;
      get('market-agent-research').hidden = true;
      get('market-agent-console').hidden = false;
      get('market-agent-messages').textContent = '';
      composeProgress().reset();
      const consoleTitle = get('market-agent-console-title');
      if (consoleTitle) consoleTitle.textContent = `${type.label} · ${company}`;
      setBusy(false, '已连接');

      // 2) 把「报告类型口径 + 标的信息」作为提示词发给智能体跑报告
      const codePart = code ? `（代码：${code}）` : '（非上市公司，未填代码）';
      const prompt = [
        type.prompt,
        `本次研究标的：${company}${codePart}。`,
        '请直接输出完整可交付的深度研究报告正文；不要只给提纲或说明。'
      ].join('\n');
      await streamPrompt(prompt, `研究标的：${company}${codePart}`, { asReport: true });
    } catch (error) {
      setBusy(false, '连接失败');
      researchFeedback(error.message || '无法连接研究智能体。', true);
    }
  }

  function marketPickWindow(kind) {
    const hub = get('market-agent-hub');
    const research = get('market-agent-research');
    const launch = get('market-agent-launch');
    const coming = get('market-agent-strategy-coming');
    if (hub) hub.hidden = true;
    if (kind === 'strategy') {
      // 战略定位尚未开放：落在占位页，不做假功能。
      if (research) research.hidden = true;
      if (launch) launch.hidden = true;
      if (coming) {
        coming.hidden = false;
        coming.scrollIntoView({ behavior: 'auto', block: 'start' });
      }
      return;
    }
    // 「确定性狠值报告」：进入「研究标的」页（选类型 + 填企业 → 跑报告）。
    if (coming) coming.hidden = true;
    if (launch) launch.hidden = true;
    if (research) {
      research.hidden = false;
      research.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }

  function marketOpenAgent(options) {
    options = options || {};
    ensureValuePage();
    clearAllValueViews();
    const authorized = isAuthorized();
    if (page) page.classList.add(authorized ? 'market-agent-active' : 'market-agent-auth-active');
    if (authView) authView.setAttribute('aria-hidden', String(authorized));
    if (webView) webView.setAttribute('aria-hidden', String(!authorized));
    setHistory({ pushHistory: options.pushHistory, replaceHistory: options.replaceHistory, view: 'market-agent' });
    document.title = authorized ? '梦工场市场专员 · 狠值投资' : '访问验证 · 梦工场市场专员';
    if (options.scroll !== false) window.scrollTo({ top: 0, behavior: 'auto' });
    if (authorized) {
      marketShowHub({ scroll: false });
      void checkStatus();
    } else {
      window.setTimeout(() => get('market-agent-username')?.focus({ preventScroll: true }), 60);
    }
  }

  function marketShowIntro(options) {
    options = options || {};
    ensureValuePage();
    clearAllValueViews();
    if (authView) authView.setAttribute('aria-hidden', 'true');
    if (webView) webView.setAttribute('aria-hidden', 'true');
    void endSession(true);
    setHistory({ pushHistory: options.pushHistory, replaceHistory: options.replaceHistory, view: 'intro' });
    document.title = '狠值投资 · 梦工场家族传承系统';
    if (options.scrollToEntry) {
      window.requestAnimationFrame(() => {
        get('value-slide-15')?.scrollIntoView({ behavior: 'auto', block: 'start' });
      });
    } else if (options.scroll !== false) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }

  /* ---------------- 会话交互 ---------------- */

  // 与身家诊断面板共用同一套气泡样式（css/wealth-agent.css 的 .wealth-agent-message），
  // 类名必须是 wealth-agent-message，早前误写成 wealth-agent-msg 导致对话区完全没有样式。
  function appendMessage(role, text) {
    const box = get('market-agent-messages');
    const article = document.createElement('article');
    article.className = `wealth-agent-message is-${role}`;
    const label = document.createElement('span');
    label.textContent = role === 'user' ? '您' : role === 'assistant' ? '梦工场市场专员' : '系统';
    const content = document.createElement('p');
    content.textContent = text;
    article.append(label, content);
    if (box) {
      box.appendChild(article);
      box.scrollTop = box.scrollHeight;
    }
    return content;
  }

  function setBusy(busy, text) {
    state.busy = busy;
    const status = get('market-agent-live-status');
    if (status && text) status.textContent = text;
    syncSendState();
    const input = get('market-agent-input');
    if (input) input.disabled = busy;
  }

  function updateStartButton() {
    const note = get('market-agent-setup-note');
    const ready = state.configured && !state.busy;
    document.querySelectorAll('[data-market-report]').forEach(button => {
      button.disabled = !ready;
    });
    document.querySelectorAll('[data-market-version]').forEach(button => {
      button.disabled = !ready;
    });
    const start = get('market-agent-start');
    if (start) start.disabled = !ready;
    syncGenerateState();
    if (note) {
      note.textContent = state.configured
        ? '服务已就绪，请选择一种报告润览类型。'
        : '服务尚未配置完成，请联系管理员。';
    }
  }

  // 第一步只选模块；第二步再选详细/简版，避免把四种模式一次摊开给用户。
  function selectReportType(reportKey) {
    if (!state.configured || state.busy) return;
    state.pendingReportType = reportKey;
    state.pendingReportVersion = '';
    document.querySelectorAll('[data-market-report]').forEach(button => {
      button.classList.toggle('is-selected', button.dataset.marketReport === reportKey);
    });
    document.querySelectorAll('[data-market-version]').forEach(button => {
      button.classList.remove('is-selected');
    });
    const step = get('market-agent-version-step');
    if (step) step.hidden = false;
    const title = get('market-agent-version-step-title');
    if (title) {
      const label = reportKey === 'unlisted' ? '非上市公司模块' : '上市公司模块';
      title.textContent = `已选择${label} · 请选择报告版本`;
    }
    const note = get('market-agent-setup-note');
    if (note) note.textContent = '选好版本后，上传报告底稿即可一键生成。';
  }

  function setGenerateFeedback(text, isError) {
    const feedback = get('market-agent-generate-feedback');
    if (!feedback) return;
    feedback.textContent = text;
    feedback.classList.toggle('is-error', Boolean(isError));
  }

  function syncGenerateState() {
    const ready = Boolean(
      state.configured && state.sessionId && state.reportType && state.reportVersion &&
      hasReportFile() && hasCompany() && !state.busy
    );
    document.querySelectorAll('[data-generate-format]').forEach(button => {
      button.disabled = !ready;
    });
    const summary = get('market-agent-generate-summary');
    if (summary) {
      const mode = REPORT_MODES[`${state.reportType}-${state.reportVersion}`];
      if (!mode) summary.textContent = '请先在上方选择模块与版本。';
      else if (!hasReportFile()) summary.textContent = `已选择${mode.label}，请上传报告底稿后选择格式。`;
      else if (!hasCompany()) summary.textContent = `已选择${mode.label}，请填写标的公司名称后再生成。`;
      else summary.textContent = `已选择${mode.label}与报告底稿，点击下方格式即可直接生成。`;
    }
  }

  /* ---------------- 运行中实时提示 ---------------- */

  // 真实专家首字要等十几秒，中间必须让人看见"在跑"。这段文案会循环播放并累计用时。
  const RUNNING_STEPS = Object.freeze([
    '已提交研究需求，正在建立私有运行环境…',
    '正在装载市场研究专家设定…',
    '正在读取你补充的材料与口径…',
    '正在搭建报告框架与章节…',
    '正在撰写研究底稿…',
    '正在核对数据口径与证据链…'
  ]);

  // 入口选择报告类型后、进入对话面板前还要建会话，这段空档也要让人看见在动。
  const CONNECT_STEPS = Object.freeze([
    '正在建立私有运行环境…',
    '正在装载市场研究专家设定…',
    '即将进入对话面板…'
  ]);

  function startNoteRotation(element, steps, intervalMs) {
    if (!element) return { stop() {} };
    let index = 0;
    element.textContent = steps[0];
    const timer = window.setInterval(() => {
      index = (index + 1) % steps.length;
      element.textContent = steps[index];
    }, intervalMs || 3500);
    return {
      stop() { window.clearInterval(timer); }
    };
  }

  function createRunningIndicator(content) {
    if (!content) return { note() {}, stop() {} };
    const wrap = document.createElement('span');
    wrap.className = 'market-agent-running';
    const dots = document.createElement('span');
    dots.className = 'market-agent-running-dots';
    dots.setAttribute('aria-hidden', 'true');
    for (let i = 0; i < 3; i += 1) dots.appendChild(document.createElement('i'));
    const label = document.createElement('span');
    label.className = 'market-agent-running-text';
    const elapsed = document.createElement('span');
    elapsed.className = 'market-agent-running-elapsed';
    wrap.append(dots, label, elapsed);
    content.appendChild(wrap);
    content.classList.add('is-running');

    let stepIndex = 0;
    let seconds = 0;
    let noteText = '';
    let stopped = false;
    const render = () => {
      label.textContent = noteText || RUNNING_STEPS[stepIndex];
      elapsed.textContent = seconds > 0 ? `已用时 ${seconds} 秒` : '';
    };
    render();
    const timer = window.setInterval(() => {
      // 会话被清空（结束会话 / 返回入口）时，气泡已被移除，这里自行收尾避免空转
      if (!content.isConnected) {
        window.clearInterval(timer);
        stopped = true;
        return;
      }
      seconds += 1;
      // 每 3 秒换一句，避免长时间停在同一行像是卡住了
      if (seconds % 3 === 0 && !noteText) stepIndex = (stepIndex + 1) % RUNNING_STEPS.length;
      render();
    }, 1000);

    return {
      note(text) {
        if (stopped || !text) return;
        noteText = String(text);
        render();
      },
      stop() {
        if (stopped) return;
        stopped = true;
        window.clearInterval(timer);
        wrap.remove();
        content.classList.remove('is-running');
      }
    };
  }

  /* ---------------- 报告导出（详细版 / 简版 × 四种格式） ---------------- */

  const EXPORT_FORMAT_PROMPT = '请选择文件格式：.md 便于再加工，.docx 便于批注，.html 便于直接阅读，.pdf 便于对外发送。';

  const EXPORT_FORMAT_HINTS = Object.freeze({
    md: '已开始下载 .md 文件，适合再加工或贴进知识库。',
    html: '已开始下载 .html 文件，双击即可用浏览器打开，样式与线上一致。',
    docx: '已开始下载 .docx 文件，可直接用 Word / WPS 打开并继续批注。',
    pdf: '已开始下载 .pdf 文件，可直接对外发送（服务端不可用时才会打开打印窗口）。'
  });

  function exporter() {
    return typeof window.MGCReportExport === 'object' && window.MGCReportExport ? window.MGCReportExport : null;
  }

  function reportFullText() {
    return reportRounds
      .map(text => String(text || '').trim())
      .filter(Boolean)
      .join('\n\n');
  }

  function syncExportPanel() {
    const panel = get('market-agent-export');
    if (!panel) return;
    const hasReport = reportFullText().length > 0;
    panel.hidden = !hasReport;
    if (!hasReport) {
      state.exportVersion = '';
      document.querySelectorAll('[data-export-version]').forEach(button => {
        button.classList.remove('is-selected');
        button.setAttribute('aria-pressed', 'false');
      });
      const formats = panel.querySelector('[data-export-formats]');
      if (formats) formats.hidden = true;
    }
  }

  function currentReportPayload(version) {
    const api = exporter();
    const preset = REPORT_PRESETS[state.reportType];
    const full = reportFullText();
    const body = version === 'brief' && api ? api.buildBrief(full) : full;
    // 研究标的路径：reportType 为空，标题用所选报告类型 + 企业名
    let title;
    if (preset) title = preset.label;
    else if (state.researchCompany) {
      const rt = RESEARCH_TYPES[state.researchType];
      title = `${state.researchCompany}${rt ? ' · ' + rt.label : ''}`;
    } else title = '梦工场报告润览';
    return {
      title,
      version,
      body,
      agentName: '梦工场市场专员',
      generatedAt: new Date(),
      sessionId: state.sessionId
    };
  }

  function setExportFeedback(text, isError) {
    const feedback = get('market-agent-export-feedback');
    if (!feedback) return;
    feedback.textContent = text;
    feedback.classList.toggle('is-error', Boolean(isError));
  }

  function selectExportVersion(version) {
    state.exportVersion = version;
    document.querySelectorAll('[data-export-version]').forEach(button => {
      const selected = button.dataset.exportVersion === version;
      button.classList.toggle('is-selected', selected);
      button.setAttribute('aria-pressed', String(selected));
    });
    const formats = get('market-agent-export')?.querySelector('[data-export-formats]');
    if (formats) formats.hidden = false;
    setExportFeedback(EXPORT_FORMAT_PROMPT, false);
    const label = version === 'brief' ? '简版' : '详细版';
    const formatsLabel = get('market-agent-export-formats-label');
    if (formatsLabel) formatsLabel.textContent = `已选择${label} · 请选择文件格式`;
  }

  /* 导出区与生成区共用 runExport，两处反馈条都要更新。 */
  function reportFeedback(text, isError) {
    setExportFeedback(text, isError);
    setGenerateFeedback(text, isError);
  }

  /* 生成 docx 走服务端完整排版（封面 / 报告说明 / 目录域 / 表格 / 页码），
   * 浏览器里那份 report-export.js 只能拼光板，客户拿到手不能用。
   * 服务端不可用时回退本地版式，不让访客卡死在这一步。 */
  async function downloadDocxViaServer(payload, api) {
    const company = (get('market-agent-company')?.value || '').trim();
    if (!company) {
      reportFeedback('请先填写标的公司名称，封面与文件名都要用到。', true);
      get('market-agent-company')?.focus();
      return;
    }
    // 封面与文件名都要写清楚是「上市/非上市」的哪一版：只写「详版」，
    // 客户过两周拿到文件夹里两个 docx 就分不清哪个是给谁的。
    const versionLabel = MODE_VERSION_LABEL[state.reportMode]
      || (payload.version === 'brief' ? '简版' : '详版');
    reportFeedback(`正在按完整版式排版（${versionLabel}）…`);
    try {
      const response = await fetch(`${API}/report/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          markdown: payload.body,
          company,
          series: '经典狠值系列',
          versionLabel,
          sessionId: payload.sessionId || ''
        })
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail?.error?.message || `服务端返回 ${response.status}`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${company}_${versionLabel}.docx`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      reportFeedback(`已按完整版式生成 .docx（${versionLabel}）：封面、报告说明、目录、页码齐全，用 Word 打开目录会自动刷新。`, false);
    } catch (error) {
      api.downloadDocx(payload);
      reportFeedback(`服务端排版不可用（${error.message}），已改用浏览器内置版式导出，不含封面与目录。`, true);
    }
  }

  /* PDF 同 docx：走服务端排成真正的 PDF 文件（封面/目录真实页码/页码），
   * 直接点一下就得到 .pdf 文件，不再让访客去打印窗口里手动「另存为 PDF」。
   * 服务端不可用时回退打印窗口，访客至少还有一条路。 */
  async function downloadPdfViaServer(payload, api) {
    const company = (get('market-agent-company')?.value || '').trim();
    if (!company) {
      setExportFeedback('请先填写标的公司名称，封面与文件名都要用到。', true);
      get('market-agent-company')?.focus();
      return;
    }
    const versionLabel = MODE_VERSION_LABEL[state.reportMode]
      || (payload.version === 'brief' ? '简版' : '详版');
    setExportFeedback(`正在排版 PDF（${versionLabel}）…`);
    try {
      const response = await fetch(`${API}/report/pdf`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          markdown: payload.body,
          company,
          series: '经典狠值系列',
          versionLabel,
          sessionId: payload.sessionId || ''
        })
      });
      if (!response.ok) {
        const detail = await response.json().catch(() => ({}));
        throw new Error(detail?.error?.message || `服务端返回 ${response.status}`);
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `${company}_${versionLabel}.pdf`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      setExportFeedback(`已生成 .pdf（${versionLabel}）：封面、报告说明、目录（真实页码）、页码齐全，可直接对外发送。`, false);
    } catch (error) {
      const result = api.printPdf(payload);
      if (!result || !result.ok) {
        setExportFeedback(
          `服务端 PDF 不可用（${error.message}），打印窗口也没能打开。请先下载 .html 再自行打印为 PDF。`,
          true
        );
        return;
      }
      setExportFeedback(
        `服务端 PDF 不可用（${error.message}），已打开打印窗口：在「目标打印机」选「另存为 PDF」即可保存。`,
        true
      );
    }
  }

  function runExport(format) {
    const api = exporter();
    if (!api) {
      setExportFeedback('导出模块未加载，请刷新页面后重试。', true);
      return;
    }
    if (!state.exportVersion) {
      setExportFeedback('请先选择详细版或简版。', true);
      return;
    }
    const payload = currentReportPayload(state.exportVersion);
    if (!String(payload.body || '').trim()) {
      setExportFeedback('当前没有可导出的正文，请先让市场专员输出报告。', true);
      return;
    }
    try {
      if (format === 'md') api.downloadMarkdown(payload);
      else if (format === 'html') api.downloadHtml(payload);
      else if (format === 'docx') { downloadDocxViaServer(payload, api); return; }
      else if (format === 'pdf') { downloadPdfViaServer(payload, api); return; }
      setExportFeedback(EXPORT_FORMAT_HINTS[format] || '已开始下载。', false);
    } catch (error) {
      setExportFeedback('导出失败，请重试或换一种格式。', true);
    }
  }

  function bindExport() {
    document.querySelectorAll('[data-export-version]').forEach(button => {
      button.addEventListener('click', () => selectExportVersion(button.dataset.exportVersion));
    });
    document.querySelectorAll('[data-export-format]').forEach(button => {
      button.addEventListener('click', () => runExport(button.dataset.exportFormat));
    });
  }

  function recordDiagnostic(payload, traceId) {    if (!payload || typeof payload !== 'object') return;
    state.latestTraceId = traceId || payload.traceId || state.latestTraceId || '';
    const box = get('market-agent-diagnostics');
    if (box) box.hidden = false;
    const traceLabel = get('market-agent-diagnostic-trace');
    if (traceLabel) traceLabel.textContent = state.latestTraceId || '尚未生成';
    const summary = get('market-agent-diagnostic-summary');
    if (summary && state.latestTraceId) {
      summary.textContent = `本次调用 Trace：${state.latestTraceId}，诊断数据已脱敏。`;
    }
    const timeline = get('market-agent-diagnostic-timeline');
    if (timeline && Array.isArray(payload.events)) {
      timeline.innerHTML = '';
      payload.events.forEach(event => {
        const li = document.createElement('li');
        li.textContent = `+${event.offsetMs || 0}ms · ${event.stage || ''} · ${event.outcome || ''}`;
        timeline.appendChild(li);
      });
    }
  }

  async function checkStatus() {
    if (!webView) return;
    const availability = get('market-agent-availability');
    try {
      const response = await fetch(`${API}/status`, { headers: { Accept: 'application/json' } });
      const payload = await response.json().catch(() => ({}));
      state.configured = Boolean(payload.configured);
      state.mode = payload.mode || 'live';
      if (availability) {
        availability.textContent = state.configured ? '服务可用' : '服务未配置';
        availability.classList.toggle('is-ready', state.configured);
        availability.classList.toggle('is-error', !state.configured);
      }
    } catch (error) {
      state.configured = false;
      if (availability) {
        availability.textContent = '服务不可用';
        availability.classList.add('is-error');
      }
    } finally {
      updateStartButton();
    }
  }

  async function startSession(reportKey, version) {
    if (!state.configured || state.busy) return;
    const preset = REPORT_PRESETS[reportKey] || REPORT_PRESETS.listed;
    const modeKey = `${reportKey}-${version || 'full'}`;
    const mode = REPORT_MODES[modeKey] || REPORT_MODES['listed-full'];
    setBusy(true, '正在创建会话…');
    document.querySelectorAll('[data-market-version]').forEach(button => {
      button.classList.toggle('is-loading', button.dataset.marketVersion === mode.version);
    });
    const connectNote = startNoteRotation(get('market-agent-setup-note'), CONNECT_STEPS, 3500);
    try {
      const response = await fetch(`${API}/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          consent: true,
          context: {
            schemaVersion: 'dreamworks-market-agent-v2',
            generatedAt: new Date().toISOString(),
            purpose: `梦工场市场专员 · ${mode.label}`,
            reportType: reportKey,
            reportVersion: mode.version,
            reportMode: mode.code,
            privacy: { namesRemoved: true, directIdentityFieldsIncluded: false }
          }
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error?.message || '无法创建市场专员会话。');
      }
      recordDiagnostic(payload.diagnostic, payload.traceId);
      activeApiBase = API;
      state.sessionId = payload.sessionId;
      state.reportType = reportKey;
      state.reportVersion = mode.version;
      state.reportMode = mode.code;
      state.pendingExportFormat = '';
      state.mode = payload.mode || state.mode;
      get('market-agent-launch').hidden = true;
      get('market-agent-console').hidden = false;
      get('market-agent-messages').textContent = '';
      composeProgress().reset();
      showFollowUps(false);
      reportRounds.length = 0;
      state.exportVersion = '';
      attachedFiles.length = 0;
      reportUploadedOnce = false;
      state.uploadedKeys = [];
      state.fileManifest = null;
      renderFileList();
      syncExportPanel();
      const consoleTitle = get('market-agent-console-title');
      if (consoleTitle) consoleTitle.textContent = mode.label;
      setGenerateFeedback(`已选择${mode.label}，上传报告底稿后可直接生成。`);
      get('market-agent-console').scrollIntoView({ behavior: 'smooth', block: 'start' });
      setBusy(false, '已连接');
      // 不预填对话内容；报告口径已通过 context.reportMode 传给服务端。
    } catch (error) {
      setBusy(false, '连接失败');
      appendMessage('error', error.message || '无法连接梦工场市场专员。');
    } finally {
      connectNote.stop();
      document.querySelectorAll('[data-market-version]').forEach(button => {
        button.classList.remove('is-loading');
      });
      updateStartButton();
    }
  }

  // 报告预览：先在网页里读，再选中一段问。正文与导出用同一份（reportFullText），
  // 所以屏幕上看到的就是导出得到的，不会出现「预览一套、文件一套」。
  function renderPreview() {
    const panel = get('market-agent-preview');
    const body = get('market-agent-preview-body');
    const meta = get('market-agent-preview-meta');
    if (!panel || !body) return;
    const text = reportFullText();
    if (!text) {
      panel.hidden = true;
      body.textContent = '';
      return;
    }
    const api = typeof window.MGCReportPreview === 'object' && window.MGCReportPreview ? window.MGCReportPreview : null;
    if (api) {
      body.innerHTML = api.toHTML(text);
      if (meta) {
        meta.textContent = `${api.countChars(text).toLocaleString('zh-CN')} 字 · ${api.chapterCount(text)} 节 · ${api.countTables(text)} 表`;
      }
    } else {
      body.textContent = text;
    }
    panel.hidden = false;
    // 刚生成完直接展开，用户要看的就是这份东西；之后他可以自己收起
    panel.open = true;
    hideQuoteButton();
  }

  function hideQuoteButton() {
    const button = get('market-agent-quote-btn');
    if (!button) return;
    button.hidden = true;
    button.dataset.quote = '';
  }

  function setQuote(text) {
    state.quote = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 800);
    const box = get('market-agent-quote');
    const label = get('market-agent-quote-text');
    if (label) {
      label.textContent = state.quote.length > 120 ? `${state.quote.slice(0, 120)}…` : state.quote;
    }
    if (box) box.hidden = !state.quote;
  }

  function clearQuote() {
    state.quote = '';
    const box = get('market-agent-quote');
    if (box) box.hidden = true;
  }

  // 发问时把引用拼进提示词；界面上只显示用户自己写的问句，不显示这一大坨
  function composeQuestion(value) {
    const question = String(value || '').trim();
    const quote = String(state.quote || '').trim();
    if (!quote) return question;
    return [
      '下面是我从刚生成的报告里引出来的原文（只做理解，不要改写报告）：',
      '"""',
      quote,
      '"""',
      '',
      `问题：${question || '这段话是什么意思？用大白话解释，并说明它对结论的影响。'}`
    ].join('\n');
  }

  function handlePreviewSelection() {
    const body = get('market-agent-preview-body');
    const wrap = get('market-agent-preview-wrap');
    const button = get('market-agent-quote-btn');
    if (!body || !wrap || !button) return;
    const selection = window.getSelection();
    const text = selection ? String(selection).trim() : '';
    if (!selection || !selection.rangeCount || text.length < 8) {
      hideQuoteButton();
      return;
    }
    const range = selection.getRangeAt(0);
    if (!body.contains(range.commonAncestorContainer)) {
      hideQuoteButton();
      return;
    }
    // 用视口坐标算，不受预览区内部滚动影响；一滚就收起来，免得按钮漂在错位置
    const rect = range.getBoundingClientRect();
    const wrapRect = wrap.getBoundingClientRect();
    button.hidden = false;
    button.dataset.quote = text;
    button.textContent = `问这段（${text.length} 字）`;
    button.style.top = `${Math.max(2, rect.top - wrapRect.top - 38)}px`;
    button.style.left = `${Math.max(6, Math.min(rect.left - wrapRect.left, wrapRect.width - 150))}px`;
  }

  // 报告生成完才出现的追问入口：客户看不懂报告时可以直接问，不用重跑一遍。
  // 追问走的还是同一个云端会话，底稿和刚生成的正文都在上下文里，所以它答得出细节。
  function showFollowUps(show) {
    const box = get('market-agent-followups');
    if (box) box.hidden = !show;
    if (!show) {
      clearShots();
      clearQuote();
      const panel = get('market-agent-preview');
      if (panel) panel.hidden = true;
      hideQuoteButton();
    }
  }

  // 追问可以贴截图：报告哪一段看不懂，截下来直接问最快。
  // 支持点按钮选图，也支持直接 Ctrl+V 粘到输入框——后者才是真实用法。
  const MAX_SHOTS = 3;
  const SHOT_TYPES = ['image/png', 'image/jpeg', 'image/webp'];
  const MAX_SHOT_BYTES = 1.5 * 1024 * 1024;
  const SHOTS_HINT = '也可以直接把截图粘贴到下面输入框（Ctrl+V），最多 3 张';
  const pendingShots = [];

  function setShotsHint(text, isError) {
    const node = get('market-agent-shots-hint');
    if (!node) return;
    node.textContent = text;
    node.classList.toggle('is-error', Boolean(isError));
  }

  function renderShots() {
    const box = get('market-agent-shots');
    if (!box) return;
    Array.from(box.querySelectorAll('img')).forEach(img => URL.revokeObjectURL(img.src));
    box.textContent = '';
    box.hidden = pendingShots.length === 0;
    pendingShots.forEach((file, index) => {
      const item = document.createElement('div');
      item.className = 'market-agent-shot';
      const img = document.createElement('img');
      img.alt = `待提问截图 ${index + 1}`;
      img.src = URL.createObjectURL(file);
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'market-agent-shot-remove';
      remove.setAttribute('aria-label', `移除第 ${index + 1} 张截图`);
      remove.textContent = '×';
      remove.addEventListener('click', () => {
        URL.revokeObjectURL(img.src);
        pendingShots.splice(index, 1);
        renderShots();
      });
      item.append(img, remove);
      box.append(item);
    });
    setShotsHint(
      pendingShots.length ? `已选 ${pendingShots.length} 张截图，最多 ${MAX_SHOTS} 张` : SHOTS_HINT,
      false
    );
  }

  function addShots(fileList) {
    const files = Array.from(fileList || []);
    for (const file of files) {
      if (pendingShots.length >= MAX_SHOTS) {
        setShotsHint(`最多 ${MAX_SHOTS} 张截图，请先删掉一张`, true);
        break;
      }
      if (!SHOT_TYPES.includes(file.type)) {
        setShotsHint('只支持 png / jpg / webp 格式的截图', true);
        continue;
      }
      if (file.size > MAX_SHOT_BYTES) {
        setShotsHint('单张截图请控制在 1.5MB 以内，太大的截图请裁一下', true);
        continue;
      }
      pendingShots.push(file);
    }
    renderShots();
  }

  function clearShots() {
    pendingShots.length = 0;
    renderShots();
    setShotsHint(SHOTS_HINT, false);
  }

  function readShot(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = String(reader.result || '');
        const comma = result.indexOf(',');
        if (comma < 0) { reject(new Error('截图读取失败')); return; }
        resolve({ mimeType: file.type, data: result.slice(comma + 1) });
      };
      reader.onerror = () => reject(new Error('截图读取失败'));
      reader.readAsDataURL(file);
    });
  }

  async function collectShots() {
    if (!pendingShots.length) return [];
    const images = await Promise.all(pendingShots.map(readShot));
    clearShots();
    return images;
  }

  async function askFollowUp(text) {
    const value = String(text || '').trim();
    if ((!value && !state.quote) || !state.sessionId || state.busy) return;
    const input = get('market-agent-input');
    if (input) input.value = '';
    const images = await collectShots();
    const prompt = composeQuestion(value);
    // 不传 asReport：这轮只做解释，答案不会并入导出正文
    streamPrompt(prompt, value || '（就选中的这段提问）', {
      progress: true,
      images,
      progressLabel: images.length ? '正在看截图…' : '正在整理回答…',
      streamingLabel: '正在输出回答…',
      progressHint: images.length
        ? '带截图的提问要 1–2 分钟（模型要读图），请不要关闭页面。'
        : '追问通常 20–60 秒，请不要关闭页面。'
    });
    clearQuote();
  }

  async function streamPrompt(prompt, displayText, options = {}) {
    if (!state.sessionId || state.busy) return false;
    if (displayText) appendMessage('user', displayText);
    setBusy(true, '市场专员正在分析…');
    const progress = options.progress ? composeProgress() : null;
    if (progress) {
      progress.start(
        options.progressLabel || '正在改写正文…',
        options.progressHint || '简版一次性生成，通常 1–2 分钟，请不要关闭页面。'
      );
    }
    const assistantContent = appendMessage('assistant', '');
    const running = createRunningIndicator(assistantContent);
    let receivedText = false;
    let promptTraceId = '';
    try {
      const payload = { prompt };
      if (Array.isArray(options.images) && options.images.length) payload.images = options.images;
      // 告诉服务端"这一轮是在出报告"，它才会把这轮正文记进管理者的转换记录。
      // 追问不带这个标记——否则问十句就变成十条记录。
      if (options.asReport) {
        payload.asReport = true;
        if (options.reportMode) payload.reportMode = options.reportMode;
      }
      const response = await fetch(`${activeApiBase}/session/${encodeURIComponent(state.sessionId)}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify(payload)
      });
      if (!response.ok) throw new Error('市场专员请求失败。');
      if (!response.body) throw new Error('浏览器未收到流式响应。');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let streamError = null;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); } catch (error) { continue; }
          if (event.type === 'trace' && event.traceId) {
            promptTraceId = event.traceId;
          } else if (event.type === 'text' && typeof event.text === 'string') {
            if (!receivedText) {
              running.stop(); // 收到首个字就撤掉进度提示，换成正文
              if (progress) progress.label(options.streamingLabel || '正在输出正文…');
            }
            receivedText = true;
            assistantContent.textContent += event.text;
            if (progress) progress.addChars(event.text.length);
            const box = get('market-agent-messages');
            if (box) box.scrollTop = box.scrollHeight;
          } else if (event.type === 'status' && event.text) {
            const status = get('market-agent-live-status');
            if (status) status.textContent = event.text;
            running.note(event.text);
            if (progress) progress.label(event.text);
          } else if (event.type === 'error') {
            recordDiagnostic(event.diagnostic, event.traceId || promptTraceId);
            streamError = new Error(event.error?.message || '市场专员未完成作答。');
          } else if (event.type === 'done') {
            recordDiagnostic(event.diagnostic, event.traceId || promptTraceId);
          }
        }
      }
      if (streamError) throw streamError;
      running.stop();
      if (!receivedText) {
        assistantContent.textContent = '本轮没有收到可显示的文本，请重试。';
        if (progress) progress.fail('没有收到正文');
      } else {
        // 只有"生成报告"那一轮才计入导出正文。追问的回答不能混进报告里——
        // 之前不分场合地 push，会在详细版生成后把一句解释拼到正文末尾，导出就废了。
        if (options.asReport) {
          reportRounds.push(assistantContent.textContent);
          syncExportPanel();
        }
        if (progress) {
          progress.finish(options.asReport
            ? `正文已生成：约 ${assistantContent.textContent.length.toLocaleString('zh-CN')} 字`
            : '回答已完成');
        }
      }
      setBusy(false, receivedText ? '本轮完成 · 可导出报告' : '本轮完成');
      get('market-agent-input')?.focus();
      return receivedText;
    } catch (error) {
      running.stop();
      assistantContent.textContent = error.message || '市场专员暂时不可用，请稍后重试。';
      setBusy(false, '连接出现问题');
      if (progress) progress.fail(error.message || '生成中断');
      return false;
    }
  }

  // 分章进度的视图控制器。详细版要跑 6–12 分钟，光有一行状态文字访客会以为卡死，
  // 所以这里给一条会自己走的进度条：秒级计时 + 批次数 + 已写字数。
  let composeProgressInstance = null;
  function composeProgress() {
    if (composeProgressInstance) return composeProgressInstance;
    const el = () => get('market-agent-progress');
    const labelEl = () => get('market-agent-progress-label');
    const metaEl = () => get('market-agent-progress-meta');
    const barEl = () => get('market-agent-progress-bar');
    const hintEl = () => get('market-agent-progress-hint');
    const DEFAULT_HINT = '详细版要分章逐批改写，全程约 6–12 分钟，请不要关闭页面。';
    let timer = null;
    let startedAt = 0;
    let chars = 0;
    let total = 0;
    let done = 0;

    function elapsedText() {
      const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }
    function setMode(mode) {
      const node = el();
      if (!node) return;
      node.classList.toggle('is-indeterminate', mode === 'indeterminate');
      node.classList.toggle('is-done', mode === 'done');
      node.classList.toggle('is-error', mode === 'error');
    }
    function paint(state) {
      const node = el();
      if (!node) return;
      const pct = total > 0 ? Math.min(100, (done / total) * 100) : 0;
      const bar = barEl();
      if (bar) {
        if (state === 'done') bar.style.width = '100%';
        else if (total > 0) bar.style.width = `${pct}%`;
        // 没拿到批次总数时（简版、或详细版还没探完章节）不写内联宽度，
        // 交给 .is-indeterminate 的 38% + 滑动动画，否则内联 0 会把它压成空条。
        else bar.style.removeProperty('width');
      }
      const parts = [];
      if (startedAt) parts.push(`已用 ${elapsedText()}`);
      if (total) parts.push(`${Math.min(done, total)}/${total} 批`);
      if (chars) parts.push(`已完成 ${chars.toLocaleString('zh-CN')} 字`);
      const meta = metaEl();
      if (meta) meta.textContent = parts.join(' · ');
    }

    composeProgressInstance = {
      start(text, hintText) {
        const node = el();
        if (!node) return;
        node.hidden = false;
        startedAt = Date.now();
        chars = 0;
        total = 0;
        done = 0;
        const label = labelEl();
        if (label) label.textContent = text || '正在准备…';
        const hint = hintEl();
        if (hint) hint.textContent = hintText || DEFAULT_HINT;
        setMode('indeterminate');
        paint('running');
        if (timer) clearInterval(timer);
        // 每秒重画一次，哪怕后端半天没动静，计时器也在走，用户就不会以为卡住
        timer = setInterval(() => paint('running'), 1000);
      },
      label(text) {
        const label = labelEl();
        if (label && text) label.textContent = text;
      },
      plan(batchCount, chapterCount) {
        total = Number(batchCount) || 0;
        if (chapterCount) {
          this.label(`底稿共 ${chapterCount} 章，分 ${total} 批改写`);
        }
        paint('running');
      },
      batch(index, batchTotal, text) {
        total = Number(batchTotal) || total;
        done = Math.max(0, (Number(index) || 1) - 1);
        if (text) this.label(text);
        setMode('running');
        paint('running');
      },
      advance(index, batchTotal) {
        total = Number(batchTotal) || total;
        done = Number(index) || done;
        setMode('running');
        paint('running');
      },
      addChars(count) {
        if (count > 0) {
          chars += count;
          paint('running');
        }
      },
      finish(text) {
        if (timer) { clearInterval(timer); timer = null; }
        setMode('done');
        this.label(text || '全部章节已完成');
        const hint = hintEl();
        if (hint) hint.textContent = '正文已就绪，可以直接导出 docx 或 PDF。';
        paint('done');
      },
      fail(text) {
        if (timer) { clearInterval(timer); timer = null; }
        setMode('error');
        this.label(text || '生成中断');
        const hint = hintEl();
        if (hint) hint.textContent = '已经写出来的章节仍保留在上面对话里，可以重试或改用简版。';
      },
      reset() {
        if (timer) { clearInterval(timer); timer = null; }
        const node = el();
        if (node) node.hidden = true;
        startedAt = 0;
        chars = 0;
        total = 0;
        done = 0;
        setMode('');
      }
    };
    return composeProgressInstance;
  }

  // 详细版走分章：服务端探章节→分批→逐批改写→合并，前端只显示进度。
  // 单轮生成写不完八九十页（云端单次调用 180 秒），所以详细版不再走 streamPrompt。
  async function streamCompose(mode) {
    if (!state.sessionId || state.busy) return null;
    setBusy(true, '正在读取底稿章节…');
    const assistantContent = appendMessage('assistant', '');
    const running = createRunningIndicator(assistantContent);
    const progress = composeProgress();
    progress.start('正在读取底稿章节结构…');

    /* 边写边排版：正文不再以原始 Markdown（满是 | 竖线）倒在聊天框里，
       而是实时渲染成排版好的文档样，写一段排一段，肉眼看到的就是成品。
       渲染较贵（几万字），因此按 900ms 节流，只重排最新全文。 */
    const previewPanel = get('market-agent-preview');
    const previewBody = get('market-agent-preview-body');
    const previewWrap = get('market-agent-preview-wrap');
    const previewApi = typeof window.MGCReportPreview === 'object' && window.MGCReportPreview ? window.MGCReportPreview : null;
    let liveText = '';
    let lastPaintAt = 0;
    const paintLive = (force) => {
      if (!previewBody || !previewApi) return;
      const now = Date.now();
      if (!force && now - lastPaintAt < 900) return;
      lastPaintAt = now;
      previewBody.innerHTML = previewApi.toHTML(liveText);
      if (previewPanel) {
        previewPanel.hidden = false;
        previewPanel.open = true;
      }
      const meta = get('market-agent-preview-meta');
      if (meta) meta.textContent = `${previewApi.countChars(liveText).toLocaleString('zh-CN')} 字 · 正在排版`;
      if (previewWrap) previewWrap.scrollTop = previewWrap.scrollHeight;
    };
    let traceId = '';
    let streamError = null;
    let report = null;
    let received = false;
    try {
      const response = await fetch(`${activeApiBase}/session/${encodeURIComponent(state.sessionId)}/compose`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ mode: mode.code, maxBatches: 8 })
      });
      if (!response.ok) throw new Error('分章生成请求失败，请重试。');
      if (!response.body) throw new Error('浏览器未收到流式响应。');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let event;
          try { event = JSON.parse(line); } catch (error) { continue; }
          if (event.type === 'trace' && event.traceId) {
            traceId = event.traceId;
          } else if (event.type === 'delta' && typeof event.text === 'string') {
            if (!received) { received = true; assistantContent.textContent = ''; running.stop(); }
            liveText += event.text;
            paintLive(false);
            progress.addChars(event.text.length);
          } else if (event.type === 'status' || event.type === 'stage') {
            if (event.text) {
              const status = get('market-agent-live-status');
              if (status) status.textContent = event.text;
              running.note(event.text);
            }
            if (event.stage === 'plan') {
              progress.plan(event.batchCount, event.chapterCount);
            } else if (event.stage === 'batch') {
              progress.batch(event.index, event.total, event.text);
            } else if (event.stage === 'outline') {
              progress.label('正在读取底稿章节结构…');
            }
            // 新一批开始前空一行，避免两章正文黏在一起
            if (event.stage === 'batch' && received && event.index > 1) {
              liveText += '\n\n';
            }
          } else if (event.type === 'batch') {
            const note = `第 ${event.index}/${event.total} 批完成（${event.chars} 字）`;
            const status = get('market-agent-live-status');
            if (status) status.textContent = note;
            running.note(note);
            progress.advance(event.index, event.total);
          } else if (event.type === 'report') {
            report = event;
          } else if (event.type === 'error') {
            recordDiagnostic(event.diagnostic, event.traceId || traceId);
            streamError = new Error(event.error?.message || '分章生成未完成。');
          } else if (event.type === 'done') {
            recordDiagnostic(event.diagnostic, event.traceId || traceId);
          }
        }
      }
      if (streamError) throw streamError;
      running.stop();
      if (!report || !report.markdown) throw new Error('分章生成没有返回合并结果，请重试。');

      const stats = report.inspection?.stats || {};
      const summary = [`已合并 ${report.chapters.length} 章，正文约 ${stats.chars || report.markdown.length} 字、${stats.tables || 0} 张表。`];
      if (report.inspection && report.inspection.ok === false) {
        summary.push(`体检提示：${report.inspection.issues.join('；')}`);
      }
      // 用合并后的正文覆盖预览，保证屏上看到的就是导出的那一版
      liveText = report.markdown;
      paintLive(true);
      if (previewWrap) previewWrap.scrollTop = 0;
      const finalMeta = get('market-agent-preview-meta');
      if (finalMeta) {
        finalMeta.textContent = `${(stats.chars || report.markdown.length).toLocaleString('zh-CN')} 字 · ${report.chapters.length} 章 · ${stats.tables || 0} 表`;
      }
      // 聊天区只留一行结论；正文统一在上方成品预览里看，不再倒原始 Markdown
      assistantContent.textContent = summary.join('\n');
      progress.finish(`全部完成：${report.chapters.length} 章、约 ${stats.chars || report.markdown.length} 字`);
      reportRounds.length = 0;
      reportRounds.push(report.markdown);
      state.composedInspection = report.inspection || null;
      syncExportPanel();
      setBusy(false, '分章完成 · 可导出报告');
      get('market-agent-input')?.focus();
      return report;
    } catch (error) {
      running.stop();
      progress.fail(error.message || '分章生成失败');
      // 已经写出来的部分继续留在成品预览里，别因为中断就白丢
      if (liveText) {
        paintLive(true);
        const meta = get('market-agent-preview-meta');
        if (meta) {
          const chars = previewApi ? previewApi.countChars(liveText) : liveText.length;
          meta.textContent = `${chars.toLocaleString('zh-CN')} 字 · 已中断（已写部分保留，可再点格式重试）`;
        }
      }
      if (!received) assistantContent.textContent = error.message || '分章生成失败，请重试。';
      else appendMessage('error', error.message || '分章生成失败，请重试。');
      setBusy(false, '生成中断');
      return null;
    }
  }

  async function onSubmit(event) {
    event.preventDefault();
    const input = get('market-agent-input');
    const value = (input?.value || '').trim();
    // 只贴了截图、只选了引用、没打字，都允许发送；模型至少知道你在问什么
    if (!value && !pendingShots.length && !state.quote) return;
    if (state.busy) return;
    if (REQUIRE_REPORT_FILE && !hasReportFile()) {
      syncSendState();
      get('market-agent-upload-report')?.focus();
      return;
    }
    if (input) input.value = '';
    try {
      // 先把本地文件真正送进服务端 workspace，再发送提问。
      await uploadAttachments();
      const images = await collectShots();
      const prompt = composeQuestion(value);
      const shown = value || (images.length ? '（截图提问）' : '（就选中的这段提问）');
      if (images.length) {
        await streamPrompt(prompt, shown, {
          progress: true,
          images,
          progressLabel: '正在看截图…',
          streamingLabel: '正在输出回答…',
          progressHint: '带截图的提问要 1–2 分钟（模型要读图），请不要关闭页面。'
        });
      } else {
        await streamPrompt(prompt, shown);
      }
      clearQuote();
    } catch (error) {
      if (input && !input.value) input.value = value;
      appendMessage('error', error.message || '附件上传失败，请重试。');
      setBusy(false, '上传失败');
    }
  }

  // 一键直达：选好模块 + 版本后，点击格式按钮即上传底稿、发送模式指令、
  // 并在专家返回正文后自动下载对应格式。聊天输入仍保留，供追加修改。
  async function runGeneration(format) {
    if (!state.sessionId || state.busy) return;
    if (!hasReportFile()) {
      setGenerateFeedback('请先上传报告底稿，再选择生成格式。', true);
      syncSendState();
      get('market-agent-upload-report')?.focus();
      return;
    }
    const mode = REPORT_MODES[`${state.reportType}-${state.reportVersion}`];
    if (!mode) {
      setGenerateFeedback('请先选择上市公司 / 非上市公司以及详细版 / 简版。', true);
      return;
    }
    if (!hasCompany()) {
      setGenerateFeedback('请先填写标的公司名称（封面与文件名要用），再点生成。', true);
      get('market-agent-company')?.focus();
      return;
    }

    state.pendingExportFormat = format;
    state.exportVersion = mode.version;
    document.querySelectorAll('[data-generate-format]').forEach(button => {
      button.classList.toggle('is-loading', button.dataset.generateFormat === format);
    });
    setGenerateFeedback(`正在按${mode.label}生成 .${format} 报告，请稍候…`);

    const deliveryHint = format === 'pdf'
      ? '完成后会打开打印面板，请在目标打印机中选择「另存为 PDF」。'
      : `完成后将自动下载 .${format} 文件。`;
    const prompt = [
      mode.prompt,
      `最终交付格式：${format.toUpperCase()}。请直接输出完整报告正文，不要只给提纲或说明；${deliveryHint}`
    ].join('\n\n');

    reportRounds.length = 0;
    syncExportPanel();
    // syncExportPanel 在无正文时会清空版本，这里重新锁定用户已选版本。
    state.exportVersion = mode.version;
    // 详细版页数多，一次写不完，改走服务端分章；简版仍是一次性生成。
    const useCompose = mode.version === 'full';
    try {
      await uploadAttachments();
      let ok = false;
      if (useCompose) {
        setGenerateFeedback(`正在按${mode.label}分章改写，详细版要分多轮完成，请先别关闭页面…`);
        const composed = await streamCompose(mode);
        ok = Boolean(composed);
      } else {
        // 简版虽然只有一轮，也要给进度条：访客看不出云端在跑，只看到白屏就以为卡死。
        ok = await streamPrompt(prompt, `请按${mode.label}生成报告（.${format}）。`, {
          progress: true,
          asReport: true,
          reportMode: mode.code,
          progressLabel: `正在按${mode.label}改写正文…`,
          streamingLabel: '正在输出正文…',
          progressHint: '简版一次性生成，通常 1–2 分钟，请不要关闭页面。'
        });
      }
      if (!ok) {
        setGenerateFeedback('本轮没有收到可导出的正文，请重试或补充底稿。', true);
        return;
      }
      runExport(format);
      // 正文已经在会话里了，把追问入口和预览放出来——看不懂时能选中一段直接问
      showFollowUps(true);
      renderPreview();
      // 只写进这台电脑的浏览器，24 小时后自动清（服务器不存正文）
      saveRecord(mode, reportFullText());
      setGenerateFeedback(format === 'pdf'
        ? '报告正文已生成，打印面板已打开；选择「另存为 PDF」即可保存。'
        : `报告正文已生成，.${format} 文件已开始下载。`);
    } catch (error) {
      setGenerateFeedback(error.message || '生成失败，请重试。', true);
      appendMessage('error', error.message || '报告生成失败，请重试。');
    } finally {
      document.querySelectorAll('[data-generate-format]').forEach(button => {
        button.classList.remove('is-loading');
      });
      state.pendingExportFormat = '';
      syncGenerateState();
    }
  }

  function returnToLaunch() {
    const consoleEl = get('market-agent-console');
    const launch = get('market-agent-launch');
    if (consoleEl) consoleEl.hidden = true;
    const consoleTitle = get('market-agent-console-title');
    if (consoleTitle) consoleTitle.textContent = '市场顾问对话';
    state.reportType = '';
    state.reportVersion = '';
    state.reportMode = '';
    state.pendingReportType = '';
    state.pendingReportVersion = '';
    state.pendingExportFormat = '';
    document.querySelectorAll('[data-market-report], [data-market-version]').forEach(button => {
      button.classList.remove('is-selected');
    });
    const versionStep = get('market-agent-version-step');
    if (versionStep) versionStep.hidden = true;
    setGenerateFeedback('请先选择报告模式并上传底稿。');
    syncGenerateState();
    /* 转换流程里从对话控制台退出，回到转换窗口（launch）。 */
    if (launch) launch.hidden = false;
    if (launch) launch.scrollIntoView({ behavior: 'auto', block: 'start' });
  }

  async function endSession(silent) {
    const sessionId = state.sessionId;
    state.sessionId = '';
    setBusy(false, '会话已结束');
    const messages = get('market-agent-messages');
    if (messages) messages.textContent = '';
    showFollowUps(false);
    reportRounds.length = 0;
    state.exportVersion = '';
    state.reportVersion = '';
    state.reportMode = '';
    state.pendingReportType = '';
    state.pendingReportVersion = '';
    state.pendingExportFormat = '';
    attachedFiles.length = 0;
    reportUploadedOnce = false;
    state.uploadedKeys = [];
    state.fileManifest = null;
    renderFileList();
    syncExportPanel();
    if (!silent) returnToLaunch();
    if (!sessionId) return;
    try {
      await fetch(`${activeApiBase}/session/${encodeURIComponent(sessionId)}/close`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
    } catch (error) { /* ignore */ }
  }

  function copyTrace() {
    if (!state.latestTraceId) return;
    const text = `WorkBuddy 市场专员诊断 Trace: ${state.latestTraceId}`;
    if (navigator.clipboard) navigator.clipboard.writeText(text).catch(() => {});
  }

  function downloadDiagnostics() {
    if (!state.latestTraceId) return;
    const payload = { traceId: state.latestTraceId, exportedAt: new Date().toISOString() };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `dreamworks-market-agent-${state.latestTraceId}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
  }

  /* ---------------- 本地文件上传（报告底稿必传 / 标的图片可选） ---------------- */

  // 报告底稿是分析的主要依据，必须上传；标的图片只用于报告封面，未上传也不影响出报告。
  const REQUIRE_REPORT_FILE = true;

  // 条目形如 { file, kind }，kind: 'report' | 'image'
  const attachedFiles = [];
  // 底稿只需在本会话内传一次，后续追问不再重复要求上传。
  let reportUploadedOnce = false;

  function filesOfKind(kind) {
    return attachedFiles.filter(item => item.kind === kind);
  }

  function hasReportFile() {
    return reportUploadedOnce || filesOfKind('report').length > 0;
  }

  // 标的公司名称是封面与文件名的必填项，没填就不允许生成。
  function hasCompany() {
    return Boolean((get('market-agent-company')?.value || '').trim());
  }

  // 发送按钮是否可用，以及上传区状态文案，都由这里统一计算，避免两处逻辑打架。
  function syncSendState() {
    const needsReport = REQUIRE_REPORT_FILE && !hasReportFile();
    const send = get('market-agent-send');
    if (send) {
      send.disabled = state.busy || !state.sessionId || needsReport;
      send.title = needsReport ? '请先上传报告底稿文件' : '';
    }
    const status = get('market-agent-upload-status');
    if (status) {
      if (hasReportFile()) {
        const uploadedImages = (state.fileManifest?.files || []).filter(file => file.kind === 'image').length;
        const images = filesOfKind('image').length + uploadedImages;
        status.textContent = images
          ? `已上传报告底稿，另有 ${images} 张封面图片，可以开始提问。`
          : '已上传报告底稿，可以开始提问。未上传标的图片，报告封面会用文字版式。';
        status.classList.remove('is-warning');
      } else {
        status.textContent = '尚未上传报告底稿，上传后「发送」才会启用。';
        status.classList.add('is-warning');
      }
    }
    syncGenerateState();
  }

  function renderFileList() {
    const list = get('market-agent-file-list');
    if (!list) return;
    list.innerHTML = '';
    if (!attachedFiles.length) {
      list.hidden = true;
      syncSendState();
      return;
    }
    list.hidden = false;
    attachedFiles.forEach((item, index) => {
      const file = item.file;
      const li = document.createElement('li');
      li.className = `is-${item.kind}`;
      const tag = document.createElement('span');
      tag.className = 'market-agent-file-tag';
      tag.textContent = item.kind === 'report' ? '底稿' : '封面图';
      const name = document.createElement('span');
      name.className = 'market-agent-file-name';
      name.textContent = file.name;
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.setAttribute('aria-label', `移除 ${file.name}`);
      remove.textContent = '×';
      remove.className = 'market-agent-file-remove';
      remove.addEventListener('click', () => {
        attachedFiles.splice(index, 1);
        // 手动移除底稿后重新要求上传，避免"显示已传过但其实已经没有文件"
        if (item.kind === 'report' && !attachedFiles.some(entry => entry.kind === 'report')) {
          reportUploadedOnce = false;
        }
        renderFileList();
      });
      li.append(tag, name, remove);
      list.appendChild(li);
    });
    syncSendState();
  }

  function bindFileUpload(buttonId, inputId, options) {
    const button = get(buttonId);
    const input = get(inputId);
    if (!button || !input) return;
    const kind = options.kind || 'report';
    button.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      const picked = Array.from(input.files || []);
      let incoming = picked;
      // 标的图片最多 3 张：按「已选图片 + 本次新选」累计判断，超过只补足到 3 张。
      // 之前只看本次新选数量，用户分次上传会累计超过 3 张，被服务端拒绝反复弹错。
      if (options.imagesOnly) {
        const alreadyImages = attachedFiles.filter(item => item.kind === 'image').length;
        const room = Math.max(0, 3 - alreadyImages);
        if (picked.length > room) {
          incoming = picked.slice(0, room);
          setGenerateFeedback(`封面图片最多 3 张，本次只保留了前 ${room} 张。`, true);
        }
      }
      incoming.forEach(file => {
        const duplicated = attachedFiles.some(item => item.file.name === file.name && item.file.size === file.size);
        if (!duplicated) attachedFiles.push({ file, kind });
      });
      input.value = ''; // 允许重复选择同一文件
      renderFileList();
    });
  }

  // 文件通道：FormData 上传到 /upload，服务端落到 workspace 并回传清单。
  // 浏览器只发新选中的文件；同一会话后续追问复用已上传清单。
  function fileKey(item) {
    return `${item.kind}:${item.file.name}:${item.file.size}`;
  }

  function pendingUploads() {
    return attachedFiles.filter(item => !state.uploadedKeys.includes(fileKey(item)));
  }

  async function uploadAttachments() {
    const pending = pendingUploads();
    if (!pending.length) return true;
    setBusy(true, '正在上传底稿与封面图…');
    const status = get('market-agent-upload-status');
    if (status) status.textContent = `正在上传 ${pending.length} 个文件，请稍候…`;
    try {
      const form = new FormData();
      form.append('sessionId', state.sessionId);
      pending.forEach(item => form.append(item.kind, item.file, item.file.name));
      /* 附件必须走会话所在的那个通道：两个专家各自管理自己的会话，
         传错通道服务端会找不到 sessionId。 */
      const response = await fetch(`${activeApiBase}/upload`, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { Accept: 'application/json' },
        body: form
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(payload.error?.message || '附件上传失败。');
      }
      state.fileManifest = payload;
      pending.forEach(item => {
        const key = fileKey(item);
        if (!state.uploadedKeys.includes(key)) state.uploadedKeys.push(key);
      });
      if ((payload.files || []).some(file => file.kind === 'report')) reportUploadedOnce = true;
      attachedFiles.length = 0;
      setBusy(false, '附件已上传');
      renderFileList();
      return true;
    } catch (error) {
      setBusy(false, '上传失败');
      renderFileList();
      throw error;
    }
  }

  function init() {
    if (!webView) return; // 未授权用户没有会话面板 DOM
    bindFileUpload('market-agent-upload-report', 'market-agent-report-input', { kind: 'report' });
    bindFileUpload('market-agent-upload-images', 'market-agent-images-input', { kind: 'image', imagesOnly: true });
    // 公司名一改，生成按钮的可用状态与提示同步刷新（必填项）
    get('market-agent-company')?.addEventListener('input', () => syncGenerateState());
    syncSendState();
    bindExport();
    document.querySelectorAll('[data-market-window]').forEach(button => {
      button.addEventListener('click', () => marketPickWindow(button.dataset.marketWindow));
    });
    document.querySelectorAll('[data-market-report]').forEach(button => {
      button.addEventListener('click', () => selectReportType(button.dataset.marketReport));
    });
    document.querySelectorAll('[data-market-version]').forEach(button => {
      button.addEventListener('click', () => void startSession(state.pendingReportType, button.dataset.marketVersion));
    });
    document.querySelectorAll('[data-generate-format]').forEach(button => {
      button.addEventListener('click', () => void runGeneration(button.dataset.generateFormat));
    });
    // 报告生成后的追问入口：点一下就把问题发出去，不用自己琢磨怎么问
    document.querySelectorAll('[data-market-followup]').forEach(button => {
      button.addEventListener('click', () => askFollowUp(button.dataset.marketFollowup));
    });
    // 截图提问：点按钮选图，或者直接把截图粘进输入框
    const shotInput = get('market-agent-shot-input');
    get('market-agent-shot-add')?.addEventListener('click', () => shotInput?.click());
    shotInput?.addEventListener('change', () => {
      addShots(shotInput.files);
      shotInput.value = '';
    });
    get('market-agent-input')?.addEventListener('paste', event => {
      const files = Array.from(event.clipboardData?.items || [])
        .filter(item => item.kind === 'file' && String(item.type).startsWith('image/'))
        .map(item => item.getAsFile())
        .filter(Boolean);
      if (!files.length) return;
      event.preventDefault();
      addShots(files);
    });
    // 预览里选中一段 → 冒出「问这段」按钮 → 点一下把它变成引用条
    const previewBody = get('market-agent-preview-body');
    previewBody?.addEventListener('mouseup', handlePreviewSelection);
    previewBody?.addEventListener('touchend', () => window.setTimeout(handlePreviewSelection, 30));
    previewBody?.addEventListener('scroll', hideQuoteButton, { passive: true });
    get('market-agent-quote-btn')?.addEventListener('click', event => {
      const quote = event.currentTarget?.dataset?.quote || '';
      if (quote) {
        setQuote(quote);
        window.getSelection()?.removeAllRanges();
        hideQuoteButton();
        get('market-agent-input')?.focus();
      }
    });
    get('market-agent-quote-remove')?.addEventListener('click', clearQuote);
    get('market-agent-form')?.addEventListener('submit', onSubmit);
    get('market-agent-back')?.addEventListener('click', returnToLaunch);
    get('market-agent-end')?.addEventListener('click', () => void endSession(false));
    get('market-agent-diagnostic-copy')?.addEventListener('click', copyTrace);
    get('market-agent-diagnostic-download')?.addEventListener('click', downloadDiagnostics);
    // 研究标的页：选类型、填企业、跑报告、进转换窗口
    document.querySelectorAll('[data-research-type]').forEach(button => {
      button.addEventListener('click', () => selectResearchType(button.dataset.researchType));
    });
    get('market-research-company')?.addEventListener('input', () => researchFeedback(''));
    get('market-research-run')?.addEventListener('click', () => void runResearchReport());
    get('market-research-convert')?.addEventListener('click', () => marketShowConvert());
    syncResearchRunState();
    window.addEventListener('pagehide', () => { void endSession(true); });
    // 进来先按 24 小时口径清一遍；页面开着不动时每 10 分钟也清一次
    renderRecords();
    window.setInterval(() => {
      const before = readRecords().length;
      const after = purgeRecords().length;
      if (after !== before) renderRecords();
    }, 10 * 60 * 1000);
    if (window.location.hash === '#market-agent') {
      window.requestAnimationFrame(() => marketOpenAgent({ replaceHistory: true, scroll: false }));
    }
  }

  window.marketOpenAgent = marketOpenAgent;
  window.marketShowIntro = marketShowIntro;
  window.marketShowHub = marketShowHub;
  window.marketShowConvert = marketShowConvert;
  window.marketShowResearch = marketShowResearch;
  window.marketPickWindow = marketPickWindow;
  window.marketEnterFromEntry = marketEnterFromEntry;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

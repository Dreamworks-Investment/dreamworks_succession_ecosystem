# 火山引擎部署配置

- 框架类型：自定义
- 运行环境：Native Node.js 20.x
- 启动命令：`./run.sh`
- 监听端口：`8000`
- 执行超时：**必须设为 `3600 Sec`**。详细版分 6~8 批逐章改写，云端每批约 4 分钟，总时长 25~35 分钟；
  2026-12-01 线上实测：留 60 秒会在「已用 1:00」处被硬掐断，前端表现为「分章生成没有返回合并结果」。
- 健康检查：HTTP GET `/`，端口 `8000`

本包不需要 `npm install`，仅使用 Node.js 20 内置模块。
PDF 排版依赖（pdfkit 及其依赖树）已整体 vendor 进包内 `vendor/`，中文字体（思源黑体，OFL 开源授权）在 `fonts/`——两者都必须在包里，删了线上 PDF 排版会直接失败。

服务必须监听 `0.0.0.0`，本包已配置。

## WorkBuddy 身家诊断专家

身家诊断第五步后的 AI 专家入口通过本站 Node 服务代理，浏览器不会获得 WorkBuddy 凭据。企业环境推荐使用 OAuth Client Credentials；后端会自动换取并缓存短期 Access Token。

- `WORKBUDDY_CLIENT_ID`：开放平台第三方应用生成的 Client ID。
- `WORKBUDDY_CLIENT_SECRET`：与该应用配套的 Client Secret。
- `WORKBUDDY_TOKEN_URL=https://copilot.tencent.com/oauth2/token`。
- `WORKBUDDY_API_KEY`：当前发布的专家要求的 Runtime secret；即使使用 OAuth 控制面认证也必须设置。
- 后端会把上面的 Key 自动映射成 `CODEBUDDY_API_KEY`，仅注入本次私有 Runtime，浏览器不可见；不再需要额外的注入开关。
- `WORKBUDDY_SOURCE_APP=dreamworks-succession-main`：用于 Runtime 可见性隔离，后续保持不变。
- `WORKBUDDY_INTERNET_ENVIRONMENT=internal`：中国版必须设置；后端会把它注入 Runtime。企业 OAuth access token 也会以 `CODEBUDDY_AUTH_TOKEN` 安全注入，不需要用户在聊天框输入 `/login`。
- `WORKBUDDY_AGENT_ID=agent_01M1AB3GRFAR44G0ED9RQ51WY9`：已发布的“身家诊断专家”Manifest ID。
- `WORKBUDDY_AGENT_NAME=身家诊断专家`。
- `WORKBUDDY_API_BASE=https://www.codebuddy.cn/v2/agentos`。
- `WORKBUDDY_MOCK=false`：生产必须保持 `false`；仅本地联调用 `true`。

可选参数及安全默认值见 `.env.example`。不要把 API Key、临时 COS 签名链接或导出的管理后台 Manifest 写入 Git。

Web Service 的请求执行超时请设为 `3600 Sec`（平台允许范围 1~3600）。原来的 120 Sec 只够单轮问答，详细版报告会被拦腰掐断。接口会每 15 秒发送一次流式心跳以避免空闲连接被代理提前关闭，但平台若采用总时长硬限制，仍需要提高该上限。

部署后的无密钥检查：访问 `GET /api/wealth-agent/status`，只会返回是否已配置、认证模式、Agent ID 和运行模式，不会返回 Client Secret、Access Token 或 ACP Token。首次真实验证建议使用一个无敏感身份信息的演示案例；成功标准为换取企业 Access Token、创建私有 Runtime、收到首轮流式回复，并在结束会话后完成 Runtime 清理。

## 战略与实践分级访问

“战略与实践”的系统介绍和“定位是中心，价值才是核心”页面保持公开；案例库与梦工场定位智体分别由两组服务端凭据保护。首页“商业模式”图片墙中的机密沟通截图复用案例库的账号密码，但签发独立的 `chat` 会话 Cookie：登录案例库不会自动解锁截图，解锁截图也不会进入案例库。请在部署平台为当前环境设置以下变量：

- `STRATEGY_CASES_USERNAME`：内部案例库账号。
- `STRATEGY_CASES_PASSWORD`：内部案例库密码。
- `STRATEGY_AGENT_USERNAME`：梦工场定位智体客户账号。
- `STRATEGY_AGENT_PASSWORD`：梦工场定位智体客户密码。
- `STRATEGY_AUTH_SESSION_SECRET`：会话签名密钥，至少 32 个随机字符。可用 `openssl rand -hex 32` 生成；它不是任何用户的登录密码。
- `STRATEGY_AUTH_SESSION_TTL_SECONDS=28800`：登录有效期，默认 8 小时，可选范围为 5 分钟至 24 小时。
- `STRATEGY_AILY_CHANNEL_TOKEN`：飞书智能体 Web SDK 页面“代码”区域给出的 `channelToken`。
- `STRATEGY_AILY_SDK_VERSION=0.0.12`。
- `STRATEGY_AILY_IFRAME_ORIGIN=https://aily.feishu.cn`。
- `STRATEGY_AILY_ALLOWED_HOST`：已加入飞书 Web SDK 域名白名单的本站线上域名，仅填主机名，不带 `https://` 和路径。

两组账号可以使用完全不同的命名和密码。不要把任何真实值写进 `.env.example`、HTML、浏览器脚本或 Git；修改环境变量后必须重新部署实例才能生效。

旧版曾把定位智体的 Web SDK `channelToken` 放在浏览器配置文件中。新版本已移除该文件；为了让历史构建包或 Git 历史中的旧值失效，建议先在飞书后台轮换/重新生成该渠道 Token，再把新值写入 `STRATEGY_AILY_CHANNEL_TOKEN`。

实现采用由服务器签名的 `HttpOnly; SameSite=Strict` 会话 Cookie。未获得案例权限时，服务器会从 HTML 中移除案例正文与数据脚本，并拒绝 `/assets/strategy/`、案例数据脚本和章节脚本的直接请求；未获得 `chat` 权限时，服务器会拒绝 `/assets/confidential/` 下原图的直接请求；未获得智体权限时，服务器不会下发智体页面或 Web SDK `channelToken`。因此这不是可用开发者工具绕过的前端遮罩。

部署后的检查顺序：

1. 无痕窗口访问 `#strategy`，确认公开介绍和价值核心页面可见。
2. 点击“翻阅合作案例”或“查看创维完整案例”，确认停留在案例库验证页；直接访问 `/assets/strategy/` 下的已知图片应返回 `404`。
3. 使用案例库凭据登录，确认十个案例及创维完整章节可见，但定位智体仍要求另一组凭据。
4. 回到首页“前世今生 → 商业模式”，确认机密沟通图片仍为锁定状态；使用同一组案例库凭据再次验证后才显示预览，并确认未登录时直接访问 `/assets/confidential/strategy-wechat-case.jpeg` 返回 `404`。
5. 退出无痕窗口后重新打开，点击“梦工场定位智体”，使用智体凭据登录并确认飞书会话面板加载。
6. 访问 `GET /api/strategy-auth/status` 只能看到权限和配置状态布尔值，不应出现账号、密码、会话密钥或飞书 Token。

## 狠值投资、身家诊断与家族信托智体

三个业务智体沿用同一套服务端认证机制，但账号、密码和 Channel Token 完全独立。请在部署平台增加以下九个环境变量：

- `VALUE_AGENT_USERNAME`、`VALUE_AGENT_PASSWORD`、`VALUE_AILY_CHANNEL_TOKEN`：梦工场投研专员。
- `WEALTH_AGENT_USERNAME`、`WEALTH_AGENT_PASSWORD`、`WEALTH_AILY_CHANNEL_TOKEN`：身家诊断顾问。
- `TRUST_AGENT_USERNAME`、`TRUST_AGENT_PASSWORD`、`TRUST_AILY_CHANNEL_TOKEN`：家族信托设立系统顾问。

三组智体共用现有的 `STRATEGY_AUTH_SESSION_SECRET`、`STRATEGY_AUTH_SESSION_TTL_SECONDS`、`STRATEGY_AILY_SDK_VERSION`、`STRATEGY_AILY_IFRAME_ORIGIN` 和 `STRATEGY_AILY_ALLOWED_HOST`。因此无需为每台设备生成 Session Secret：它是部署实例统一使用的服务端签名密钥，所有访问者由服务器签发各自的 HttpOnly 会话 Cookie。

登录某一智体只授予该智体的权限，不会解锁其他智体。未登录时，服务器会移除对应智体正文；登录成功并刷新后，认证封面也会从 HTML 中移除，再通过该智体专属接口下发 Channel Token。

部署检查：分别用无痕窗口打开 `#value-agent`、`#wealth-agent`、`#trust-agent`，确认各自只接受对应账号密码；登录后检查会话面板能载入，且页面源代码与 `GET /api/strategy-auth/status` 均不包含任何真实凭据或 Token。

## 梦工场市场专员（WorkBuddy）

狠值投资页的「梦工场市场专员」使用独立的 `market` 认证 scope，登录后站内载入 WorkBuddy 会话面板。它与飞书智体隔离，不使用 Channel Token。请在部署平台增加：

- `MARKET_AGENT_USERNAME`、`MARKET_AGENT_PASSWORD`：市场专员登录账号密码（独立权限，与其他专员互不相通）。
- `MARKET_WORKBUDDY_AGENT_ID`（可选）：市场专员 WorkBuddy 专家 Manifest ID；未设置时回退到 `WORKBUDDY_AGENT_ID`。
- `MARKET_WORKBUDDY_AGENT_NAME`（可选）：市场专员专家名称，默认「梦工场市场专员」。

WorkBuddy Runtime 凭据（`WORKBUDDY_CLIENT_ID`、`WORKBUDDY_CLIENT_SECRET`、`WORKBUDDY_API_KEY` 等）与身家诊断专家共用同一套，无需重复配置。市场专员 API 走 `/api/market-agent/*`，只有持有 `market` 授权 Cookie 的浏览器可访问；对应前端与会话面板受服务端保护块保护，未登录用户不会收到相关 HTML。

部署检查：无痕窗口打开 `#market-agent`，未登录时应只看到认证封面；用市场专员账号登录后刷新，认证封面移除、会话面板出现，`GET /api/market-agent/status` 返回配置状态，`GET /api/strategy-auth/status` 不含任何凭据。

- `MARKET_WORKBUDDY_MODEL_ID`（可选）：钉住市场专员用的模型。**默认不设置 = auto**（云端按任务自选模型）。要钉住时填 ACP `session/new` 返回的模型清单里的值（如 `deepseek-v4.1-flash`、`glm-5.3-flash`、`deepseek-v4-pro`）。
- `WORKBUDDY_PROMPT_TIMEOUT_MS`（可选）：单轮对话超时，默认 **10 分钟**。简版（B/D）是一次性生成十万字上下，原来写死 180 秒会把它拦在半截，而访客在页面上只看到"生成完了"，察觉不到正文被截断。不要调小。
- `WORKBUDDY_FILE_TEXT_BYTES`（可选）：单个 txt/md 底稿注入提示词的上限，**默认 1MB**（中文约 35 万字，一次深度研报底稿 200–300KB 能整份进来）。不要调小：超限会把底稿截断，访客看不到任何提示，模型只能拿到后半段缺失的稿子照常写完。上级还有 `WORKBUDDY_MAX_PROMPT_BYTES`（市场专员默认 4MB）兜底，顶到那一条会直接报"输入过大"而不是静默截断。

## 转换记录（管理者查看）

市场专员每成功生成一份报告，服务端会落一份正文 + 一行索引到实例磁盘的 `data/report-archive/`。访客侧看不到（访客只在自己浏览器里存最近几条，24 小时自清）；管理者通过独立口令查看：

- `MARKET_ADMIN_PASSWORD`：管理口令，**至少 8 位**；需要多个人/多个口令时用 `|` 分隔（如 `aaa11111|bbb22222`），短于 8 位的会被忽略。未配置时该页面显示"未配置"，记录不可查看——不会静默放开。
- 不要复用 `MARKET_AGENT_PASSWORD`：市场专员账号是共享给所有访客的，用它守记录等于让甲客户看到乙客户的报告。
- 访问入口：`GET /admin/report-records`（页面本身不含数据）。
- 接口：`GET /api/market-admin/records`、`GET /api/market-admin/records/:id`、`DELETE /api/market-admin/records/:id`、`GET /api/market-admin/export`，全部要口令（口令换过之后旧登录立即失效；登录 10 次/15 分钟限流）。
- 记录**不自动清理**，需要在页面上逐条删；没有批量删除或清空。

**重要：记录存在实例本地磁盘**。火山引擎重新发布通常会给一个新实例，`data/` 不会跟着走——换实例后旧记录就没了。发布前先在页面上点「导出全部」下载一份存档；要真正长期留存，应改存对象存储/数据库（当前未实现）。`data/` 既不进发布包也不进 Git。

## 企业线上参访子应用

`office-tour/` 已作为主站的独立子应用挂载在 `/office-tour/`，主导航中的“企业参访”会进入该地址。必须使用带结尾斜杠的 URL；服务端会将 `/office-tour` 永久重定向到 `/office-tour/`，确保相对资源路径正确。

办公实景可能包含人员、屏幕、白板和内部空间关系，因此生产环境默认采用独立访问验证。参访会话只使用 `dw_office_tour` Cookie，不复用、签发或撤销 `dw_auth_cases`、`dw_auth_agent`、`dw_auth_value`、`dw_auth_wealth`、`dw_auth_trust` 等业务系统 Cookie。登录参访不会解锁案例库或智体，登录任何业务系统也不会解锁参访。请设置：

- `OFFICE_TOUR_PUBLIC=false`：默认值；保持参访受保护。
- `OFFICE_TOUR_USERNAME`、`OFFICE_TOUR_PASSWORD`：参访专用账号和密码。
- `OFFICE_TOUR_SESSION_SECRET`：参访专用 Cookie 签名密钥，至少 32 个字符，建议用 `openssl rand -hex 32` 生成；不要复用业务系统签名密钥。
- `OFFICE_TOUR_SESSION_TTL_SECONDS=28800`：默认 8 小时，可选范围 5 分钟至 24 小时。

只有全部影像通过人员肖像、屏幕内容、白板信息、办公室门牌及空间安全审查后，才能将 `OFFICE_TOUR_PUBLIC=true`。公开模式不再要求账号，其余三个参访模式与资源路径不变。

上线检查顺序：

1. 不带 Cookie 访问 `/office-tour`，确认跳转至 `/office-tour/` 并显示参访验证页；直接请求 `/office-tour/media/01/01.jpeg` 应返回 `404`。
2. 使用错误密码确认返回通用错误，不回显账号；连续失败会触发速率限制。
3. 使用参访凭据进入，确认 14 站索引、实景漫游、3D 空间图和 3D 路线体验均可加载。
4. 登录参访后打开 `GET /api/strategy-auth/status`，确认所有业务权限仍保持原状态；反向也要验证业务登录不会进入参访。
5. 点击参访页右上角“退出参访”，确认原图再次返回 `404`。
6. 请求 `/office-tour/not-found.js`，必须得到真正的 `404`，不能回退到主站 HTML。

所有参访响应都带有内容类型保护、同源框架限制、最小权限策略和 CSP；受保护模式下 HTML、JSON、脚本及图像均使用 `private, no-store`，避免共享缓存保存内部影像。

## 研究标的专家（与「研报精修师」拆分，2026-12-03）

官网「研究标的」页给一个标的跑深度报告时，走的是**另一个独立的 WorkBuddy 专家**，不再和精修 / 转换共用一个 Agent。

拆开的原因：两者共用一个 Agent 时，给一个标的也会落到精修专家身上，几十秒吐一段"结论速览"，既不走八章框架，也不调用报告技能；而精修专家同时还要处理转换窗口的逐批改写，两套职责互相污染。

两条通道：

| 前端入口 | 后端前缀 | 环境变量 | 职责 |
|---|---|---|---|
| 转换窗口 / 底稿精修 | `/api/market-agent` | `MARKET_WORKBUDDY_AGENT_ID` | 把上传底稿按章节精修成成品 |
| 研究标的 / 深度报告 | `/api/research-agent` | `MARKET_RESEARCH_WORKBUDDY_AGENT_ID` | 按行业路由到通用 / 创新药 / 科技三个报告技能 |

- `MARKET_RESEARCH_WORKBUDDY_AGENT_ID`：投研报告助手的 Manifest ID。留空则回退到 `MARKET_WORKBUDDY_AGENT_ID`，行为与拆分前一致，可作紧急回滚。
- `MARKET_RESEARCH_WORKBUDDY_AGENT_NAME`：默认「梦工场投研报告助手」。
- `MARKET_RESEARCH_WORKBUDDY_MODEL_ID`：建议钉住高档模型（如 `deepseek-v4-pro`）。留空 = auto，长报告容易被分到快档。

两个通道共用同一套 `market` 登录权限，未登录访问 `/api/research-agent/*` 同样返回 404。

再加第三类专家：`server.js` 的 `agentChannels` 表加一条记录、`js/market-agent.js` 加一个前缀常量、再配一个环境变量即可，不需要改路由判断。

上线检查：

1. 未登录访问 `GET /api/research-agent/status` 应返回 404。
2. 登录市场专员后访问 `GET /api/research-agent/status`，返回 `configured: true`，Agent ID 是投研报告助手。
3. 「研究标的」页跑一只科技股，确认走八章框架、耗时在 6–12 分钟量级；若 1 分钟内出稿，说明仍落在精修专家或快档模型上。
4. 回「转换窗口」跑一次详细版，确认分章精修与导出仍然正常——这一步专门验证拆分没有影响精修链路。

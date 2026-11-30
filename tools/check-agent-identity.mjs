/* 验证「当前配置的专家 ID」是不是真的那个装了 report-converter 的专家。
 *
 * 为什么需要它：云端 Runtime 只认「已发布的 agent ID」，专家包本身（zip）不能直接调。
 * 而 ID 配错时不会报错——它会老老实实调一个通用智能体，照样给你回话、照样出报告，
 * 只是口径完全不是你要的。这种错静默发生，只能主动问一句「你是谁」才看得出来。
 *
 * 用法：
 *   1) .env 里把 WORKBUDDY_MOCK 改成 false（mock 模式走预置假回复，问不出真身份）
 *   2) node tools/check-agent-identity.mjs
 *   3) 跑完把 .env 的 WORKBUDDY_MOCK 改回 true
 *
 * 会消耗一次极小的模型调用（实测约 9 秒、两百余字）。不读底稿、不生成报告。
 */

import { createDreamworksServer } from "../server.js";

const PORT = 8127;
const QUESTION =
  "请只用几行回答：1）你的专家名称是什么；2）你已加载的技能（skill）名称有哪些；" +
  "3）你是否支持把研报底稿改写成「非上市公司研究报告」（详细版/简版）。只列名称与是否，不要展开。";

if (String(process.env.WORKBUDDY_MOCK || "").toLowerCase() === "true") {
  console.log("⚠️  .env 里 WORKBUDDY_MOCK 还是 true，现在问出来的身份是假的。");
  console.log("   先把 WORKBUDDY_MOCK 改成 false，再跑这个脚本。");
  process.exit(2);
}

const server = createDreamworksServer();
await new Promise(r => server.listen(PORT, "127.0.0.1", r));
const base = `http://127.0.0.1:${PORT}`;

try {
  const login = await fetch(`${base}/api/strategy-auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({
      scope: "market",
      username: process.env.MARKET_AGENT_USERNAME,
      password: process.env.MARKET_AGENT_PASSWORD
    })
  });
  if (login.status !== 200) {
    console.log(`❌ 市场专员登录失败（${login.status}），检查 MARKET_AGENT_USERNAME / PASSWORD。`);
    process.exit(1);
  }
  const cookie = (login.headers.getSetCookie ? login.headers.getSetCookie() : [])
    .map(c => c.split(";")[0]).join("; ");

  const status = await (await fetch(`${base}/api/market-agent/status`, { headers: { Cookie: cookie } })).json();
  console.log("配置：", JSON.stringify({
    mode: status.mode, authMode: status.authMode,
    agentId: status.agentId, agentName: status.agentName
  }));

  const created = await (await fetch(`${base}/api/market-agent/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({ consent: true, context: { schemaVersion: "dreamworks-market-agent-v2" } })
  })).json();
  if (!created.sessionId) {
    console.log("❌ 建会话失败：", JSON.stringify(created).slice(0, 300));
    process.exit(1);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 260000);
  const res = await fetch(`${base}/api/market-agent/session/${created.sessionId}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/x-ndjson", Cookie: cookie },
    body: JSON.stringify({ prompt: QUESTION }),
    signal: controller.signal
  });

  let buf = "";
  let text = "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.type === "text" && ev.text) text += ev.text;
      } catch {}
    }
  }
  clearTimeout(timer);

  await fetch(`${base}/api/market-agent/session/${created.sessionId}/close`, {
    method: "POST", headers: { "Content-Type": "application/json", Cookie: cookie }, body: "{}"
  }).catch(() => {});

  console.log("\n===== 专家原话 =====\n" + (text || "(空回复)") + "\n====================");

  const looksGeneric = /Auto|通用智能体|通用助手/.test(text);
  const looksReport = /report-converter|非上市|研报|狠值/.test(text);

  console.log("");
  if (looksGeneric && !looksReport) {
    console.log("❌ 结论：现在这个 agent 是通用智能体，不是你的报告专家。");
    console.log("   去 WorkBuddy「发布管理 → 专家」找到你的专家，复制 Manifest ID，");
    console.log("   填进 MARKET_WORKBUDDY_AGENT_ID 后重新跑本脚本。");
    process.exit(1);
  } else if (looksReport) {
    console.log("✅ 结论：这个 agent 认识报告转换，大概率是对的专家。建议再实跑一份底稿确认。");
  } else {
    console.log("⚠️  结论：无法自动判定，请人工读上面的原话。");
  }
} catch (error) {
  console.log("❌ 调用失败：", error.name === "AbortError" ? "超时" : error.message);
  process.exit(1);
} finally {
  server.close();
  setTimeout(() => process.exit(process.exitCode || 0), 300);
}

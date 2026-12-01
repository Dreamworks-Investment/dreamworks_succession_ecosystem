/**
 * 四模式路由自检。
 *
 * 用户的原话：「别人进非上市公司界面，选择详细版就是出非上市公司详细版」——
 * 这条不能靠我口头保证，要能被验证。权威口径来自专家包的
 * skills/report-converter/references/mode-router.md：
 *
 *   A 上市·详细   listed-field-rules  + mode-a-detailed   不裁
 *   B 上市·简版   listed-field-rules  + mode-a-detailed   + lite-chapters
 *   C 非上市·详细 content-rewrite-rules + mode-c-detailed  不裁
 *   D 非上市·简版 content-rewrite-rules + mode-d-lite     + lite-chapters
 *
 * 这里同时验证「前端点了哪个按钮 → 服务端算出哪个模式 → 注入的是哪几份规则」整条链。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildReportSpec, resolveReportMode, specPlan } from "../report-spec.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const EXPERT_REFERENCES = "C:/Users/46243/.workbuddy/plugins/marketplaces/my-experts/plugins/report-converter/skills/report-converter/references";

let failures = 0;
function check(label, fn) {
  try { fn(); console.log(`  ✓ ${label}`); }
  catch (error) { console.log(`  ✗ ${label} → ${error.message}`); failures += 1; }
}

// 各规则文件的指纹（首行标题），用来确认注入的确实是对的那几份
const FINGERPRINT = {
  "listed-field-rules.md": "# 上市公司报告转换规则（模式 A / B）",
  "content-rewrite-rules.md": "# 内容改写规则",
  "mode-a-detailed.md": "# 模式 A：上市公司·详细版",
  "mode-c-detailed.md": "# 模式 C：非上市公司·详细版",
  "mode-d-lite.md": "# 模式 D：非上市公司·简版",
  "lite-chapters.md": "# 简版章节裁剪规则（模式 B / D）"
};

const TRUTH = {
  A: {
    context: { reportType: "listed", reportVersion: "full" },
    files: ["listed-field-rules.md", "mode-a-detailed.md"],
    forbidden: ["content-rewrite-rules.md", "mode-c-detailed.md", "mode-d-lite.md", "lite-chapters.md"]
  },
  B: {
    context: { reportType: "listed", reportVersion: "brief" },
    files: ["listed-field-rules.md", "mode-a-detailed.md", "lite-chapters.md"],
    forbidden: ["content-rewrite-rules.md", "mode-c-detailed.md", "mode-d-lite.md"]
  },
  C: {
    context: { reportType: "unlisted", reportVersion: "full" },
    files: ["content-rewrite-rules.md", "mode-c-detailed.md"],
    forbidden: ["listed-field-rules.md", "mode-a-detailed.md", "mode-d-lite.md", "lite-chapters.md"]
  },
  D: {
    context: { reportType: "unlisted", reportVersion: "brief" },
    files: ["content-rewrite-rules.md", "mode-d-lite.md", "lite-chapters.md"],
    forbidden: ["listed-field-rules.md", "mode-a-detailed.md", "mode-c-detailed.md"]
  }
};

console.log("四模式路由：");

for (const [code, truth] of Object.entries(TRUTH)) {
  check(`${code} 模式：前端选「${truth.context.reportType} + ${truth.context.reportVersion}」应路由到 ${code}`, () => {
    const resolved = resolveReportMode(truth.context);
    assert.equal(resolved, code, `实际路由到 ${resolved || "(空)"}`);
  });

  check(`${code} 模式：显式带 reportMode 时以显式为准`, () => {
    const resolved = resolveReportMode({ ...truth.context, reportMode: code });
    assert.equal(resolved, code);
  });

  check(`${code} 模式：注入的规则必须是 ${truth.files.join(" + ")}`, () => {
    const spec = buildReportSpec(truth.context);
    assert.equal(spec.mode, code);
    for (const file of truth.files) {
      assert.ok(
        spec.text.includes(FINGERPRINT[file]),
        `缺少 ${file}（首行「${FINGERPRINT[file]}」没出现）`
      );
    }
    for (const file of truth.forbidden) {
      assert.ok(
        !spec.text.includes(FINGERPRINT[file]),
        `不该出现 ${file}，但找到了「${FINGERPRINT[file]}」`
      );
    }
  });
}

check("模式 D 不能把「清除上市字段」写成删除论证链，必须带上压缩手法文件", () => {
  const spec = buildReportSpec({ reportType: "unlisted", reportVersion: "brief" });
  assert.ok(spec.text.includes("mode-d-lite.md") || spec.text.includes("模式 D：非上市公司·简版"));
});

check("非上市模式绝不能注入上市字段规则（否则会告诉模型「保留股价市值」）", () => {
  for (const context of [TRUTH.C.context, TRUTH.D.context]) {
    const spec = buildReportSpec(context);
    assert.ok(!spec.text.includes("上市公司报告转换规则"), `${spec.mode} 模式混入了上市规则`);
  }
});

check("四个模式的注入体积都要能塞进一次调用（< 60KB）", () => {
  for (const code of Object.keys(TRUTH)) {
    const spec = buildReportSpec(TRUTH[code].context);
    assert.ok(spec.bytes > 1000, `${code} 模式规则过小，可能没读到文件`);
    assert.ok(spec.bytes < 60 * 1024, `${code} 模式规则 ${spec.bytes} 字节，太大`);
  }
});

/* ---------- 前端：按钮 → code ---------- */

const front = readFileSync(resolve(ROOT, "js/market-agent.js"), "utf8");
const PAIRS = [
  ["listed-full", "A"],
  ["listed-brief", "B"],
  ["unlisted-full", "C"],
  ["unlisted-brief", "D"]
];
for (const [key, code] of PAIRS) {
  check(`前端按钮 ${key} 必须对应 ${code} 模式`, () => {
    const block = front.slice(front.indexOf(`'${key}':`), front.indexOf(`'${key}':`) + 400);
    assert.ok(block.includes(`code: '${code}'`), `${key} 的 code 不是 ${code}`);
  });
}
check("进入会话时要把 reportMode 放进 context 传给服务端", () => {
  assert.ok(front.includes("reportMode: mode.code"), "context 里没带 reportMode");
});

/* ---------- 服务端：优先用 context.reportMode ---------- */

const agent = readFileSync(resolve(ROOT, "workbuddy-agent.js"), "utf8");
check("服务端分章生成必须按会话 context 里的模式走", () => {
  assert.ok(agent.includes("resolveReportMode(record.context)"), "composeSession 没有按 context 取模式");
});
check("规则注入只在会话第一轮做一次，后续轮次靠会话历史", () => {
  assert.ok(agent.includes("!record.specInjected && config.reportSpecEnabled"), "缺少一次性注入判断");
});

/* ---------- 与专家包原件比对（本机有才比，线上没有则跳过） ---------- */

const copyPairs = Object.keys(FINGERPRINT);
// 哈希前归一化换行符：git autocrlf 会把工作区文件转成 CRLF，而专家包原件是 LF，
// 内容其实一字不差——比对的是内容，不是字节。
const norm = (buf) => createHash("sha256").update(buf.toString("utf8").replace(/\r\n/g, "\n")).digest("hex");
if (existsSync(EXPERT_REFERENCES)) {
  for (const file of copyPairs) {
    check(`${file} 与专家包原件一字不差`, () => {
      const local = norm(readFileSync(resolve(ROOT, "report-spec", file)));
      const origin = norm(readFileSync(resolve(EXPERT_REFERENCES, file)));
      assert.equal(local, origin, "内容被改过，不是专家包原文");
    });
  }
} else {
  console.log("  · 本机没找到专家包原件，跳过一致性比对（线上服务器不会有这份包，属正常）");
}

if (failures) {
  console.error(`\n四模式路由自检未通过：${failures} 项`);
  process.exit(1);
}

const sizes = Object.keys(TRUTH)
  .map(code => `${code} ${buildReportSpec(TRUTH[code].context).bytes} 字节`)
  .join(" / ");
console.log(`\nPASS mode-routing（${sizes}）`);

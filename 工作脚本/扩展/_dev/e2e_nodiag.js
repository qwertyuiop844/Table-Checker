/**
 * e2e_nodiag.js —— 在真实 Edge 里确认「AI 诊断卡」已经彻底移除，且面板其余部分照常工作
 *
 * 两件事：
 *   1. 面板能正常启动（main.js / ui.js 删改后没有运行时错误），且界面里找不到诊断卡；
 *   2. 拿一份假核对结果直接走 renderResult，确认差异卡、计数片、导出按钮都还在。
 *
 * 用法：node e2e_nodiag.js [调试端口]
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = Number(process.argv[2] || 9251);
const BASE = "http://127.0.0.1:8765";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(cond, msg, extra) {
  if (cond) {
    pass++;
    console.log("  ✓ " + msg);
  } else {
    fail++;
    console.log("  ✗ " + msg + (extra === undefined ? "" : "  → " + JSON.stringify(extra)));
  }
}

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  if (!m) throw new Error("background.js 里没找到 FILES");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
  return r.result.value;
}

async function openPage(url) {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  const target = await res.json();
  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  for (let i = 0; i < 40; i++) {
    if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
    await sleep(150);
  }
  return p;
}

/** 普通页面里没有 chrome.storage，先把最小桩打上，面板才启动得起来 */
const CHROME_STUB = `
  window.chrome = window.chrome || {};
  window.chrome.storage = window.chrome.storage || { local: {} };
  window.chrome.storage.local.get = function () { return Promise.resolve({}); };
  window.chrome.storage.local.set = function () { return Promise.resolve(); };
`;

async function injectAll(p) {
  await p.send("Runtime.evaluate", { expression: CHROME_STUB, sourceURL: "chrome-stub.js" });
  const files = sourceFiles();
  for (const rel of files) {
    const code = fs.readFileSync(path.join(EXT, rel), "utf8");
    const r = await p.send("Runtime.evaluate", { expression: code, sourceURL: rel });
    if (r.exceptionDetails) throw new Error(`${rel} 注入失败：${r.exceptionDetails.text}`);
  }
  return files;
}

(async () => {
  const files = sourceFiles();
  console.log(`注入 ${files.length} 个正式源码文件`);
  ok(!files.some((f) => /diagnose/.test(f)), "注入清单里已经没有 diagnose.js", files.filter((f) => /diagnose/.test(f)));

  // ---------------------------------------------------------------- 1. 面板整体启动
  console.log("\n[1] 面板启动（mock-gongdan.html）");
  {
    const p = await openPage(`${BASE}/mock-gongdan.html`);
    await injectAll(p);

    const started = await ev(p, "(() => { try { window.__GONGDAN_ASSIST.start(); return 'ok'; } catch (e) { return String(e && e.message); } })()");
    ok(started === "ok", "面板启动无异常", started);
    await sleep(600);

    const st = await ev(p, `(() => {
      const host = document.querySelector('.host');
      if (!host) return {noHost: true};
      const root = host.shadowRoot;
      return {
        panel: !!root.querySelector('.panel'),
        ver: (root.querySelector('.ver') || {}).textContent || '',
        collectRow: (root.querySelectorAll('.row').length),
        txt: (root.querySelector('.panel') || {}).textContent || ''
      };
    })()`);
    ok(!st.noHost && st.panel, "面板已挂载", st);
    const mfVer = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8")).version;
    ok(st.ver === "v" + mfVer, "面板版本号与 manifest 一致", { panel: st.ver, manifest: mfVer });
    ok(!/AI 诊断/.test(st.txt || ""), "界面里找不到「AI 诊断」字样");
    ok(!/本地可解释模型/.test(st.txt || ""), "界面里找不到「本地可解释模型」字样");
    p.close();
  }

  // ---------------------------------------------------------------- 2. 结果渲染
  console.log("\n[2] 结果渲染（假数据，走真实 renderResult）");
  {
    const p = await openPage(`${BASE}/mock-gongdan.html`);
    await injectAll(p);

    const out = await ev(p, `(() => {
      const api = window.__GD.ui.create({ onPickLedger() {}, onRescan() {}, onReset() {}, onRun() {}, onClose() {} });
      const result = {
        stats: { systemCount: 3, ledgerCount: 2, matchedCount: 2, fieldMismatch: 0, missingInLedger: 1, missingInSystem: 0, ambiguous: 0, pendingMissingInSystem: 0 },
        diffs: [
          { kind: 'missing_in_ledger', orderId: '12345-0921', message: '台账里没有这条', confidence: 0.95, systemOrder: { cells: ['12345-0921'] } }
        ],
        warnings: [],
        columnPairs: [{ sys: '工单编号', led: '工单编号', how: '表头相同' }],
      };
      api.renderResult(result, { finalized: true });
      const root = document.querySelector('.host').shadowRoot;
      return {
        aiBox: root.querySelectorAll('.ai-box').length,
        aiScore: root.querySelectorAll('.ai-score').length,
        cards: root.querySelectorAll('.card').length,
        chips: root.querySelectorAll('.chip').length,
        sum: (root.querySelector('.ft .sum') || {}).textContent || '',
        exportDisabled: !!root.querySelector('.primary') && root.querySelector('.primary').disabled,
        txt: (root.querySelector('.panel') || {}).textContent || ''
      };
    })()`);

    ok(out.aiBox === 0 && out.aiScore === 0, "诊断卡没有渲染出来", out);
    ok(out.cards === 1, "差异卡照常渲染", out.cards);
    ok(out.chips >= 1, "计数片照常渲染", out.chips);
    ok(!/AI 诊断/.test(out.txt || ""), "结果区没有残留诊断文案");
    ok(/差异|漏录|忘删|全对上了/.test(out.sum || ""), "底部结论行正常", out.sum);
    p.close();
  }

  // ---------------------------------------------------------------- 3. 导出不再有诊断页
  console.log("\n[3] 导出报告的工作表");
  {
    const p = await openPage(`${BASE}/mock-gongdan.html`);
    await injectAll(p);

    const sheets = await ev(p, `(async () => {
      const result = {
        stats: { systemCount: 3, ledgerCount: 2, matchedCount: 2, fieldMismatch: 0, missingInLedger: 1, missingInSystem: 0, ambiguous: 0, pendingMissingInSystem: 0 },
        diffs: [{ kind: 'missing_in_ledger', orderId: '12345-0921', message: '台账里没有这条', confidence: 0.95, systemOrder: { cells: ['12345-0921'] } }],
        warnings: [], columnPairs: [],
      };
      const list = window.__GD.report.buildSheets(result, { ledgerName: '测试.xlsx' });
      return list.map((s) => s.name);
    })()`);
    ok(Array.isArray(sheets), "报告能生成", sheets);
    ok(!sheets.some((n) => /诊断/.test(n)), "报告里没有「AI诊断」页", sheets);
    ok(sheets.includes("汇总"), "汇总页还在", sheets);
    p.close();
  }

  console.log("\n----------------------------------------");
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) process.exit(1);
})().catch((e) => {
  console.error("E2E_FAIL " + (e && e.message));
  process.exit(1);
});

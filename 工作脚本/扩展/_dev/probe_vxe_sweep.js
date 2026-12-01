/**
 * probe_vxe_sweep.js —— vxe 虚拟表格：自动读全表 vs 真值
 *
 * vxe 只渲染屏幕上的十几行，滚过去就没了。之前的做法是"用户自己滚 + 我们采样"，
 * 慢慢滑也读不全。这里验「自动读全表」：程序自己按屏滚，读完跟真值比。
 *
 * 真值算法：把表体滚到底，每 300px 采一次屏幕上的 tr[rowid]，去重后的集合大小。
 *
 * 用法：node probe_vxe_sweep.js "https://vxetable.cn/v3/#/toolbar/api"
 * 前置：Edge --headless=new --remote-debugging-port=9271
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = process.env.CDP_PORT || "9271";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URL_ARG = process.argv[2] || "https://vxetable.cn/v3/#/toolbar/api";

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

const STUB = `(() => {
  if (window.__stubReady) return; window.__stubReady = 1;
  window.chrome = window.chrome || {};
  window.chrome.storage = { local: { get: () => Promise.resolve({}), set: () => Promise.resolve(), remove: () => Promise.resolve() } };
  window.chrome.runtime = { sendMessage: () => Promise.reject(new Error("no bg")), onMessage: { addListener() {} }, getURL: (p) => p, getManifest: () => ({ version: "x" }), id: "t" };
})();`;

async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  }
  return r.result.value;
}

const WRAP = `.vxe-table--body-inner-wrapper, .vxe-table--body`;

const SHAPE = `(() => {
  const W = window.__GONGDAN_ASSIST;
  if (!W) return null;
  const pv = W._pv();
  const s = window.__GD.preview.stats(pv);
  const recs = pv.records || [];
  const first = recs[0] || null;
  return { total: s.total, headers: first ? first.fields.map(f => f.k) : [] };
})()`;

(async () => {
  const t = await (
    await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(URL_ARG)}`, { method: "PUT" })
  ).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  for (let k = 0; k < 100; k++) {
    if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
    await sleep(150);
  }
  await sleep(4500);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", {
      expression: fs.readFileSync(path.join(EXT, rel), "utf8"),
      sourceURL: rel,
    });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败：" + r.exceptionDetails.text);
  }
  await ev(p, "window.__GONGDAN_ASSIST.start()");
  await sleep(400);

  // ---------- 真值 ----------
  const geo = JSON.parse(
    await ev(p, `(() => { const w = document.querySelector("${WRAP}"); return JSON.stringify({ sh: w.scrollHeight, ch: w.clientHeight }); })()`)
  );
  console.log(`  表体：可滚 ${geo.sh}px，可视 ${geo.ch}px`);

  const truth = new Set();
  for (let y = 0; y <= geo.sh; y += 300) {
    await ev(p, `(() => { document.querySelector("${WRAP}").scrollTop = ${y}; return 1; })()`);
    await sleep(500);
    const ids = JSON.parse(
      await ev(
        p,
        `(() => JSON.stringify([...document.querySelectorAll(".vxe-table--body tr")].map(t => t.getAttribute("rowid")).filter(Boolean)))()`
      )
    );
    ids.forEach((i) => truth.add(i));
  }
  await ev(p, `(() => { document.querySelector("${WRAP}").scrollTop = 0; return 1; })()`);
  await sleep(800);
  console.log(`  真值：表体一共有 ${truth.size} 行（按 rowid 去重）`);

  // ---------- 自动读全表 ----------
  await ev(p, `window.__GONGDAN_ASSIST._reset(false)`);
  await sleep(400);
  const clicked = await ev(
    p,
    `(() => {
      const h = document.querySelector('.host'); if (!h) return false;
      const r = h.shadowRoot;
      const b = [...r.querySelectorAll('button')].find(x => x.textContent.trim() === '自动读全表');
      if (!b) return false;
      b.click(); return true;
    })()`
  );
  if (!clicked) throw new Error("没找到「自动读全表」按钮");
  const t0 = Date.now();
  for (let i = 0; i < 400; i++) {
    const label = await ev(
      p,
      `(() => { const h = document.querySelector('.host'); if (!h) return ''; const b = [...h.shadowRoot.querySelectorAll('button')].find(x => /自动读全表|停止读取/.test(x.textContent)); return b ? b.textContent.trim() : ''; })()`
    );
    if (label === "自动读全表") break;
    await sleep(300);
  }
  const used = ((Date.now() - t0) / 1000).toFixed(1);
  await sleep(600);

  const s = await ev(p, SHAPE);
  console.log(`  自动读取用时 ${used}s，读到 ${s.total} 条`);
  console.log(`  列名：${s.headers.slice(0, 8).join(" | ")}`);

  const hit = Math.round((s.total / truth.size) * 1000) / 10;
  console.log(`\n覆盖率 ${hit}%（${s.total} / ${truth.size}）`);

  const bad = [];
  if (s.total < truth.size * 0.95) bad.push(`少了 ${truth.size - s.total} 条`);
  if (s.total > truth.size * 1.05) bad.push(`多了 ${s.total - truth.size} 条（可能重复计入）`);
  if (!s.headers.length) bad.push("没有列名");
  if (bad.length) {
    console.log("结论：不通过 —— " + bad.join("；"));
    process.exit(1);
  }
  console.log("结论：通过 —— 条数与真值一致");
  process.exit(0);
})().catch((e) => {
  console.error("探针异常：", e && e.stack ? e.stack : e);
  process.exit(2);
});

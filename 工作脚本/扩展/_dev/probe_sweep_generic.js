/**
 * probe_sweep_generic.js —— 普通长表格：自动读全表 vs 页面里真实的行
 *
 * 同花顺、豆瓣这类页面，整张表其实都在 DOM 里，只是屏幕外看不见。
 * 原来的采集只读屏幕内的行，屏幕外的要靠用户滚到那里才读得到。
 * 这里验「自动读全表」：程序自己滚到底，读完跟 DOM 里的真实行数比。
 *
 * 用法：node probe_sweep_generic.js "https://basic.10jqka.com.cn/601318/finance.html"
 * 前置：Edge --headless=new --remote-debugging-port=9271
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = process.env.CDP_PORT || "9271";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URL_ARG = process.argv[2];
if (!URL_ARG) {
  console.error("用法：node probe_sweep_generic.js <url>");
  process.exit(2);
}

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

/** 页面里"行数最多的那张表"就是主表，行数就是真值 */
const TRUTH = `(() => {
  let best = null, bestN = 0;
  for (const t of document.querySelectorAll("table")) {
    const n = t.querySelectorAll("tbody tr").length;
    if (n > bestN) { bestN = n; best = t; }
  }
  if (!best) return JSON.stringify({ rows: 0 });
  const keys = new Set();
  for (const tr of best.querySelectorAll("tbody tr")) {
    const td = tr.querySelector("td");
    const k = td ? td.innerText.trim() : "";
    if (k) keys.add(k);
  }
  const head = [...best.querySelectorAll("thead tr")].map(tr => [...tr.children].map(c => c.innerText.trim()));
  return JSON.stringify({ rows: bestN, uniq: keys.size, head: head[head.length - 1] || [] });
})()`;

const SHAPE = `(() => {
  const W = window.__GONGDAN_ASSIST;
  if (!W) return null;
  const pv = W._pv();
  const s = window.__GD.preview.stats(pv);
  const recs = pv.records || [];
  const first = recs[0] || null;
  return { total: s.total, headers: first ? first.fields.map(f => f.k) : [] };
})()`;

const label = async (p) =>
  ev(
    p,
    `(() => { const h = document.querySelector('.host'); if (!h) return ''; const b = [...h.shadowRoot.querySelectorAll('button')].find(x => /自动读全表|停止读取/.test(x.textContent)); return b ? b.textContent.trim() : ''; })()`
  );

(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(URL_ARG)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  for (let k = 0; k < 120; k++) {
    if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
    await sleep(150);
  }
  await sleep(5000);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", {
      expression: fs.readFileSync(path.join(EXT, rel), "utf8"),
      sourceURL: rel,
    });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败：" + r.exceptionDetails.text);
  }
  await ev(p, "window.__GONGDAN_ASSIST.start()");
  await sleep(500);

  const truth = JSON.parse(await ev(p, TRUTH));
  console.log(`  页面主表：${truth.rows} 行（首列去重 ${truth.uniq} 个）`);
  if (truth.head.length) console.log(`  表头：${truth.head.slice(0, 8).join(" | ")}`);

  const clicked = await ev(
    p,
    `(() => {
      const h = document.querySelector('.host'); if (!h) return false;
      const b = [...h.shadowRoot.querySelectorAll('button')].find(x => x.textContent.trim() === '自动读全表');
      if (!b) return false;
      b.click(); return true;
    })()`
  );
  if (!clicked) throw new Error("没找到「自动读全表」按钮");

  const t0 = Date.now();
  for (let i = 0; i < 400; i++) {
    if ((await label(p)) === "自动读全表") break;
    await sleep(300);
  }
  const used = ((Date.now() - t0) / 1000).toFixed(1);
  await sleep(800);

  const s = await ev(p, SHAPE);
  console.log(`  自动读取用时 ${used}s，读到 ${s.total} 条`);
  if (s.headers.length) console.log(`  采到的列：${s.headers.slice(0, 8).join(" | ")}`);

  const hit = truth.uniq ? Math.round((s.total / truth.uniq) * 1000) / 10 : 0;
  console.log(`\n覆盖率 ${hit}%（${s.total} / ${truth.uniq}）`);
  if (s.total < truth.uniq * 0.95) {
    console.log(`结论：不通过 —— 少了 ${truth.uniq - s.total} 条`);
    process.exit(1);
  }
  console.log("结论：通过");
  process.exit(0);
})().catch((e) => {
  console.error("探针异常：", e && e.stack ? e.stack : e);
  process.exit(2);
});

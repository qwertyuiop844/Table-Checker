/**
 * probe_sweep_diag.js —— 自动读全表少的那几条到底是谁
 *
 * 只做对比：DOM 里主表的每一行，在不够的名单里就是"漏了"，
 * 在采集结果里但 DOM 里没有的就是"多了"。逐条打出来，不猜。
 *
 * 用法：node probe_sweep_diag.js "https://basic.10jqka.com.cn/601318/finance.html"
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = process.env.CDP_PORT || "9271";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const URL_ARG = process.argv[2];
if (!URL_ARG) process.exit(2);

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

/** DOM 里主表的每一行（按单元格文字拼成一行文本） */
const DOM_ROWS = `(() => {
  // 同花顺这类页面把表拆成"左边一列科目名 + 右边一整块数值"两张表。
  // 科目名只能在"每行只有一格"的那张表里找，数值表的第一格是数字，比不了。
  const tables = [...document.querySelectorAll("table")].map(t => {
    const rows = [...t.querySelectorAll("tbody tr")];
    let cells = 0;
    for (const tr of rows) cells += tr.children.length;
    return { t, rows: rows.length, per: rows.length ? cells / rows.length : 0 };
  }).filter(x => x.rows >= 5);
  if (!tables.length) return JSON.stringify([]);
  const nameTable = tables.slice().sort((a, b) => a.per - b.per)[0];
  const out = [];
  for (const tr of nameTable.t.querySelectorAll("tbody tr")) {
    const cells = [...tr.children].map(c => (c.innerText || "").replace(/\\s+/g, " ").trim());
    out.push(cells);
  }
  return JSON.stringify(out);
})()`;

const PV_ROWS = `(() => {
  const pv = window.__GONGDAN_ASSIST._pv();
  return JSON.stringify((pv.records || []).map(r => (r.fields || []).map(f => String(f.v == null ? "" : f.v).replace(/\\s+/g, " ").trim())));
})()`;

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
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败：" + r.exceptionDetails.text);
  }
  await ev(p, "window.__GONGDAN_ASSIST.start()");
  await sleep(500);

  await ev(
    p,
    `(() => { const h = document.querySelector('.host'); const b = [...h.shadowRoot.querySelectorAll('button')].find(x => x.textContent.trim() === '自动读全表'); b.click(); return 1; })()`
  );
  for (let i = 0; i < 400; i++) {
    const l = await ev(
      p,
      `(() => { const h = document.querySelector('.host'); const b = [...h.shadowRoot.querySelectorAll('button')].find(x => /自动读全表|停止读取/.test(x.textContent)); return b ? b.textContent.trim() : ''; })()`
    );
    if (l === "自动读全表") break;
    await sleep(300);
  }
  await sleep(800);

  const dom = JSON.parse(await ev(p, DOM_ROWS));
  const got = JSON.parse(await ev(p, PV_ROWS));
  console.log(`DOM 主表 ${dom.length} 行，采到 ${got.length} 条\n`);

  // 按第一列（科目名）比：数值列多一列少一列不算漏，缺一整条才算
  const nameOf = (cells) => String(cells[0] == null ? "" : cells[0]).replace(/\s+/g, "");
  const domNames = new Set(dom.map(nameOf).filter(Boolean));
  const gotNames = new Set(got.map(nameOf).filter(Boolean));
  const missed = [...domNames].filter((n) => !gotNames.has(n));
  const extra = [...gotNames].filter((n) => !domNames.has(n));

  console.log(`DOM 里有、采集里没有的科目（${missed.length}）：`);
  for (const n of missed) console.log("  - " + n);
  console.log(`\n采集里有、DOM 里没有的科目（${extra.length}）：`);
  for (const n of extra) console.log("  + " + n);

  // 逐单元格再比一次：名字对上的行，列数差多少
  const domByName = new Map(dom.map((c) => [nameOf(c), c]));
  const widthDiff = [];
  for (const row of got) {
    const n = nameOf(row);
    const d = domByName.get(n);
    if (!d) continue;
    if (d.length !== row.length) widthDiff.push({ 科目: n, DOM列数: d.length, 采集列数: row.length });
  }
  if (widthDiff.length) {
    console.log(`\n列数对不上的行（${widthDiff.length}）：`);
    for (const w of widthDiff.slice(0, 10)) console.log(`  · ${w.科目}：DOM ${w.DOM列数} 列 / 采集 ${w.采集列数} 列`);
  }

  process.exit(0);
})().catch((e) => {
  console.error("探针异常：", e && e.stack ? e.stack : e);
  process.exit(2);
});

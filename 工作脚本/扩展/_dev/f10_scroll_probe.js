// 真实 F10 页面横滑探针：检查滚动到不同位置后，表头是否仍能被正确识别。
// 用法：node f10_scroll_probe.js 9244
"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = Number(process.argv[2] || 9244);
const SRC = path.join(__dirname, "..", "src");
const FILES = [
  "core/normalize.js",
  "core/xlsx.js",
  "core/ledger.js",
  "core/columns.js",
  "core/session.js",
  "core/reconcile.js",
  "core/diagnose.js",
  "page/scan.js",
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const tab = list.find((x) => x.type === "page" && x.url.includes("finance"));
  if (!tab) throw new Error("没有找到 finance 页面");
  const p = await new CDP(tab.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  for (const f of FILES) {
    const code = fs.readFileSync(path.join(SRC, f), "utf8");
    const r = await p.send("Runtime.evaluate", { expression: code, returnByValue: true });
    if (r.exceptionDetails) throw new Error("注入失败：" + f);
  }
  const ev = async (expr) => {
    const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };

  const scrollables = await ev(`(() => Array.from(document.querySelectorAll('*')).filter(el => {
    const s = getComputedStyle(el);
    return el.scrollWidth > el.clientWidth + 40 && el.clientWidth > 80;
  }).map(el => ({
    tag: el.tagName, cls: String(el.className || '').slice(0, 80),
    sw: el.scrollWidth, cw: el.clientWidth, left: Math.round(el.getBoundingClientRect().left),
    tables: el.querySelectorAll('table').length,
    text: (el.textContent || '').trim().slice(0, 40)
  })).sort((a,b) => b.sw - a.sw).slice(0, 8))()`);
  console.log("可横滑容器：", JSON.stringify(scrollables, null, 2));
  const idx = await ev(`(() => {
    const els = Array.from(document.querySelectorAll('*')).filter(el => {
      const s = getComputedStyle(el);
      return el.scrollWidth > el.clientWidth + 40 && el.clientWidth > 80 && el.querySelector('table');
    });
    if (!els.length) return -1;
    els.sort((a,b) => b.scrollWidth-a.scrollWidth);
    window.__f10ScrollEl = els[0];
    return 0;
  })()`);
  if (idx < 0) throw new Error("没有找到带 table 的横向滚动容器");

  const first = await ev(`(() => { const r=__GD.scan.readPage(); window.__prefEl=r.info.el; window.__prefHeaders=(r.info.columnMeta||[]).map(c=>c.name); return {ok:r.ok,orders:r.orders.length,headers:window.__prefHeaders.slice(0,6)}; })()`);
  console.log("锁定主表：", JSON.stringify(first));
  const positions = [0, 0.25, 0.5, 0.75, 1];
  for (const frac of positions) {
    await ev(`(() => { const el=window.__f10ScrollEl; el.scrollLeft=(el.scrollWidth-el.clientWidth)*${frac}; el.dispatchEvent(new Event('scroll')); })()`);
    await sleep(1800);
    const out = await ev(`(() => {
      const r=__GD.scan.readPage({ preferEl: window.__prefEl, preferHeaders: window.__prefHeaders });
      const h=(r.info&&r.info.columnMeta||[]).slice(0,8).map(c=>c.name);
      return { ok:r.ok, orders:(r.orders||[]).length, key:r.info&&r.info.keyColumnName,
        headers:h, first:(r.orders&&r.orders[0]&&r.orders[0].orderId)||'', warns:(r.info&&r.info.warnings||[]).slice(0,2) };
    })()`);
    if (Math.abs(frac - 0.25) < 0.001) {
      const cands = await ev(`(() => __GD.scan.collectCandidates().map((c,i) => {
        const h=__GD.ledger.detectHeaderRow(c.rows,Math.min(c.rows.length,10));
        return {i,kind:c.kind,rows:c.rows.length,score:__GD.scan.scoreRows(c.rows),header:h.headerIndex,
          head:(h.headerIndex>=0?(c.rows[h.headerIndex]||[]):[]).slice(0,6),
          cls:String(c.el&&c.el.className||"").slice(0,60),tag:c.el&&c.el.tagName,
          firstRows:(c.rows||[]).slice(0,3).map(r=>({len:r.length,cells:r.slice(0,8)})),
          maxCols:(c.rows||[]).reduce((m,r)=>Math.max(m,r.length),0)};
      }))()`);
      console.log("25%候选：", JSON.stringify(cands, null, 2));
    }
    console.log(`${Math.round(frac*100)}%`, JSON.stringify(out));
  }
  p.close();
  process.exit(0);
})().catch((e) => { console.error("FAIL", e && e.stack ? e.stack : e); process.exit(1); });

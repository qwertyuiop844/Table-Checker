"use strict";
const fs = require("fs"), path = require("path");
const { CDP } = require("./cdp");
const PORT = process.env.CDP_PORT || "9271";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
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
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const url = process.argv[2];
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 100; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(4500);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败");
  }
  const r1 = await ev(p, `(() => { const pg = __GD.scan.readPage({}); window.__pvEl = pg.info.el; window.__pvHd = (pg.info.columnMeta||[]).map(c=>c.name); return JSON.stringify({ ok: pg.ok, n:(pg.rows||[]).length }); })()`);
  console.log("首屏:", r1);
  for (const y of [900, 1400, 1800, 2400]) {
    await ev(p, `(() => { const w = document.querySelector(".vxe-table--body-inner-wrapper"); if (w) w.scrollTop = ${y}; return 1; })()`);
    await sleep(1300);
    const out = await ev(p, `(() => {
      const pg = __GD.scan.readPage({ preferEl: window.__pvEl, preferHeaders: window.__pvHd });
      const cands = __GD.scan.collectCandidates();
      const hit = cands.find(c => c.el === window.__pvEl);
      return JSON.stringify({
        y: ${y}, ok: pg.ok, changed: !!(pg.info && pg.info.tableChanged),
        rows: (pg.rows||[]).length, orders: (pg.orders||[]).length,
        cands: cands.length,
        hit: hit ? { rows: (hit.rows||[]).length, score: __GD.scan.scoreRows(hit.rows), kind: hit.kind } : null,
        names: ((pg.info && pg.info.columnMeta)||[]).map(c=>c.name).slice(0,8),
        warn: ((pg.info && pg.info.warnings)||[])[0] || "",
      });
    })()`);
    console.log(out);
  }
  p.close(); process.exit(0);
})();

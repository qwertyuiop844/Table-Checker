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
  await ev(p, `(() => { const pg = __GD.scan.readPage({}); window.__pvEl = pg.info.el; window.__pvHd = (pg.info.columnMeta||[]).map(c=>c.name); return 1; })()`);
  await ev(p, `(() => { const w = document.querySelector(".vxe-table--body-inner-wrapper"); if (w) w.scrollTop = 1800; return 1; })()`);
  await sleep(1200);
  const out = await ev(p, `(() => {
    const cands = __GD.scan.collectCandidates();
    const list = cands.map(c => {
      const r = c.el ? c.el.getBoundingClientRect() : null;
      return {
        kind: c.kind, aux: !!c.aux, rows: (c.rows||[]).length,
        score: __GD.scan.scoreRows(c.rows),
        cls: c.el ? String(c.el.className||"").slice(0,45) : "",
        box: r ? [Math.round(r.top), Math.round(r.height), Math.round(r.width)] : null,
        sameAsPrev: c.el === window.__pvEl,
        head0: ((c.rows||[])[0]||[]).slice(0,6).map(x=>String(x).slice(0,14)),
      };
    });
    // 手算 pickPreferred 的判据
    const hit = cands.find(c => c.el === window.__pvEl);
    let aff = null, names = [];
    if (hit) {
      const rows = hit.rows || [];
      const hi = (() => { try { return __GD.ledger ? -1 : -1; } catch(e) { return -1; } })();
      names = (rows[0]||[]).map(x=>String(x).trim()).filter(Boolean);
      const norm = x => String(x).toLowerCase().replace(/\\s+/g,"");
      const A = new Set(names.map(norm)), B = new Set((window.__pvHd||[]).map(norm));
      let h = 0; for (const x of A) if (B.has(x)) h++;
      aff = (A.size && B.size) ? h / Math.min(A.size, B.size) : 0;
    }
    return JSON.stringify({ n: cands.length, list, hitBox: !!hit, aff, names: names.slice(0,8), prevHd: window.__pvHd }, null, 1);
  })()`);
  console.log(out.slice(0, 3500));
  p.close(); process.exit(0);
})();

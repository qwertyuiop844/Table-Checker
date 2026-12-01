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
  // 滚到失败点，然后按不同延迟连读
  const out = await ev(p, `(async () => {
    const w = document.querySelector(".vxe-table--body-inner-wrapper");
    const log = [];
    const probe = (tag) => {
      const cands = __GD.scan.collectCandidates();
      const hit = cands.find(c => c.el === window.__pvEl);
      const pg = __GD.scan.readPage({ preferEl: window.__pvEl, preferHeaders: window.__pvHd });
      log.push({
        tag, cands: cands.length,
        hit: hit ? (hit.rows||[]).length : null,
        elInDom: document.contains(window.__pvEl),
        ok: pg.ok, changed: !!(pg.info && pg.info.tableChanged),
      });
    };
    for (let round = 0; round < 4; round++) {
      w.scrollTop = 1800 + round * 37;
      probe("t0");
      await new Promise(r => requestAnimationFrame(() => r()));
      probe("raf1");
      await new Promise(r => setTimeout(r, 60));
      probe("t60");
      await new Promise(r => setTimeout(r, 300));
      probe("t360");
      await new Promise(r => setTimeout(r, 800));
      probe("t1160");
    }
    return JSON.stringify(log);
  })()`);
  JSON.parse(out).forEach(x => console.log(`${x.tag.padEnd(6)} cands=${x.cands} hitRows=${x.hit} elInDom=${x.elInDom} ok=${x.ok} changed=${x.changed}`));
  p.close(); process.exit(0);
})();

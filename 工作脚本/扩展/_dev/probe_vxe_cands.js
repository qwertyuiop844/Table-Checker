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
  const scrollY = Number(process.argv[3] || 0);
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 100; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(4000);
  if (scrollY) { await ev(p, `window.scrollTo(0, ${scrollY}); true`); await sleep(1500); }
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败");
  }
  const out = await ev(p, `(() => {
    const tables = [...document.querySelectorAll("table")].filter(t => t.rows && t.rows.length);
    const info = tables.map((t, i) => {
      const r = t.getBoundingClientRect();
      const th = t.tHead ? [...t.tHead.rows].map(x => x.innerText.replace(/\\s+/g," ").trim().slice(0,80)) : [];
      return {
        i, cls: (t.className||"").slice(0,40), rows: t.rows.length,
        w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top + scrollY),
        thead: th.join(" || ").slice(0, 120),
        first: (t.rows[0] ? t.rows[0].innerText.replace(/\\s+/g," ").trim().slice(0,80) : ""),
        last: (t.rows[t.rows.length-1] ? t.rows[t.rows.length-1].innerText.replace(/\\s+/g," ").trim().slice(0,60) : ""),
      };
    });
    const page = __GD.scan.readPage({});
    const names = (page.info && page.info.columnMeta || []).map(c => c.name);
    return JSON.stringify({ tables: info, picked: { ok: page.ok, names, rows: (page.rows||[]).length, hi: page.info && page.info.headerIndex } }, null, 1);
  })()`);
  const d = JSON.parse(out);
  console.log("=== 页面上的 table ===");
  d.tables.forEach(x => console.log(`[${x.i}] rows=${x.rows} w=${x.w} h=${x.h} top=${x.top} cls=${x.cls}\n     thead=${x.thead || "(无)"}\n     首行=${x.first}`));
  console.log("=== readPage ===");
  console.log("ok:", d.picked.ok, "行数:", d.picked.rows, "headerIndex:", d.picked.hi);
  console.log("列名:", d.picked.names.join(" | "));
  p.close(); process.exit(0);
})();

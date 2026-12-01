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
const STUB = `window.chrome=window.chrome||{};window.chrome.storage=window.chrome.storage||{local:{get:()=>Promise.resolve({}),set:()=>Promise.resolve(),remove:()=>Promise.resolve()}};window.chrome.runtime=window.chrome.runtime||{sendMessage:()=>Promise.reject(new Error("no bg")),onMessage:{addListener(){}},getURL:p=>p,getManifest:()=>({version:"x"})};`;
async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(process.argv[2])}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 100; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(4500);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败");
  }
  const out = await ev(p, `(() => {
    const pg = __GD.scan.readPage({});
    const cands = __GD.scan.collectCandidates();
    return JSON.stringify({
      rows: (pg.rows||[]).length,
      anchors: pg.rows && pg.rows.anchors ? pg.rows.anchors.length : "none",
      anchorSample: pg.rows && pg.rows.anchors ? pg.rows.anchors.slice(0,5) : null,
      orders: (pg.orders||[]).length,
      orderAnchors: (pg.orders||[]).slice(0,5).map(o=>o.anchor),
      candRowsAnchors: cands.slice(0,3).map(c => c.rows && c.rows.anchors ? c.rows.anchors.length : "none"),
      trRowIds: [...document.querySelectorAll(".vxe-table--body tr")].slice(0,3).map(t=>t.getAttribute("rowid")),
    }, null, 1);
  })()`);
  console.log(out);
  p.close(); process.exit(0);
})();

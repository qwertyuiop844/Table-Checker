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
const STUB = `window.chrome=window.chrome||{};window.chrome.storage=window.chrome.storage||{local:{get:()=>Promise.resolve({}),set:()=>Promise.resolve(),remove:()=>Promise.resolve()}};window.chrome.runtime=window.chrome.runtime||{sendMessage:()=>Promise.reject(new Error("no bg")),onMessage:{addListener(){}},getURL:p=>p};`;
async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(process.argv[2])}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 80; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(3500);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败");
  }
  const out = await ev(p, `(() => {
    const page = __GD.scan.readPage({});
    const rows = page.rows || [];
    const hi = page.info.headerIndex;
    const hdr = rows[hi] || [];
    const data = rows.slice(hi + 1);
    const per = hdr.map((name, ci) => {
      const vals = data.map(r => String(r[ci]==null?"":r[ci]).trim());
      const filled = vals.filter(Boolean);
      const uniq = new Set(filled);
      const nums = filled.filter(v => /^[-+]?[\\d,]+(\\.\\d+)?%?$/.test(v)).length;
      const avgLen = filled.length ? filled.reduce((a,b)=>a+b.length,0)/filled.length : 0;
      return { ci, name, n: filled.length, uniq: uniq.size, uniqueRate: +(filled.length?uniq.size/filled.length:0).toFixed(2),
        fillRate: +(data.length?filled.length/data.length:0).toFixed(2), avgLen: +avgLen.toFixed(1), numRate: +(filled.length?nums/filled.length:0).toFixed(2) };
    });
    return JSON.stringify({ keyColumn: page.info.keyColumn, rows: rows.length, hi, per }, null, 1);
  })()`);
  console.log(out);
  p.close(); process.exit(0);
})();

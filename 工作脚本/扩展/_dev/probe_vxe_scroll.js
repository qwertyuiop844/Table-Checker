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
  // 找滚动容器：能滚且包含表格的那一个
  const info = await ev(p, `(() => {
    const tabs = [...document.querySelectorAll("table")];
    const host = tabs.length ? tabs[0] : null;
    const out = [];
    document.querySelectorAll("div,section,main").forEach(n => {
      if (n.scrollHeight > n.clientHeight + 120 && n.clientHeight > 200) {
        out.push({ cls: (n.className||"").toString().slice(0,50), sh: n.scrollHeight, ch: n.clientHeight, hasTable: host ? n.contains(host) : false });
      }
    });
    return JSON.stringify(out.slice(0, 8));
  })()`);
  console.log("滚动容器候选:", info);
  const N = 8;
  for (let i = 0; i <= N; i++) {
    const y = i * 600;
    const st = await ev(p, `(() => {
      const tabs = [...document.querySelectorAll("table")];
      const host = tabs.length ? tabs[0] : null;
      let best = null;
      document.querySelectorAll("div,section,main").forEach(n => {
        if (best) return;
        if (n.scrollHeight > n.clientHeight + 120 && n.clientHeight > 200 && (!host || n.contains(host))) best = n;
      });
      if (best) best.scrollTop = ${y};
      return best ? best.scrollTop + "/" + best.scrollHeight : "none";
    })()`);
    await sleep(1200);
    const r = await ev(p, `(() => {
      const page = __GD.scan.readPage({});
      const names = (page.info && page.info.columnMeta || []).map(c => c.name);
      const rows = page.rows || [];
      return JSON.stringify({ ok: page.ok, n: rows.length, hi: page.info && page.info.headerIndex, names, first: rows[1] ? rows[1].join("|").slice(0,90) : "" });
    })()`);
    const d = JSON.parse(r);
    console.log(`y=${y} [${st}] ok=${d.ok} 行=${d.n} hi=${d.hi} 列(${d.names.length})=${d.names.join(" / ")}`);
  }
  p.close(); process.exit(0);
})();

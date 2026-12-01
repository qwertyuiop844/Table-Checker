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
  // 首屏先采一次，记住 tableEl / tableHeaders（模拟用户第一次识别）
  const first = await ev(p, `(() => {
    const page = __GD.scan.readPage({});
    window.__pvEl = page.info.el; window.__pvHd = page.info.headers || (page.info.columnMeta||[]).map(c=>c.name);
    return JSON.stringify({ ok: page.ok, el: page.info.el ? page.info.el.className : null, hd: window.__pvHd });
  })()`);
  console.log("首屏:", first);
  for (let i = 1; i <= 6; i++) {
    const y = i * 900;
    const st = await ev(p, `(() => {
      const w = document.querySelector(".vxe-table--body-inner-wrapper");
      if (!w) return "no-wrapper";
      w.scrollTop = ${y};
      return w.scrollTop + "/" + w.scrollHeight;
    })()`);
    await sleep(1000);
    const r = await ev(p, `(() => {
      const page = __GD.scan.readPage({ preferEl: window.__pvEl, preferHeaders: window.__pvHd });
      const names = (page.info && page.info.columnMeta || []).map(c => c.name);
      return JSON.stringify({
        ok: page.ok, n: (page.rows||[]).length, changed: !!(page.info && page.info.tableChanged),
        warns: (page.info && page.info.warnings || []).slice(0,2),
        names: names.slice(0, 9),
        first: (page.rows && page.rows[1]) ? page.rows[1].join("|").slice(0,80) : "",
        bodyRows: document.querySelectorAll(".vxe-table--body tr").length,
        hdrVisible: (() => { const h = document.querySelector(".vxe-table--header"); if (!h) return "no-hdr"; const b = h.getBoundingClientRect(); return Math.round(b.top) + "," + Math.round(b.height); })(),
      });
    })()`);
    const d = JSON.parse(r);
    console.log(`scrollTop=${y} [${st}] ok=${d.ok} rows=${d.n} changed=${d.changed} hdr=${d.hdrVisible} bodyTr=${d.bodyRows}\n   列=${d.names.join(" / ")}\n   行1=${d.first}${d.warns.length ? "\n   警告=" + d.warns.join(";") : ""}`);
  }
  p.close(); process.exit(0);
})();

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
  await sleep(4000);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败");
  }
  await ev(p, "__GONGDAN_ASSIST.start(); true");
  await sleep(500);
  const out = await ev(p, `(() => {
    __GONGDAN_ASSIST._scan();
    const pv = __GONGDAN_ASSIST._pv();
    const before = __GD.preview.fieldNames(pv);
    const o1 = __GD.preview.toOrders(pv);
    const idx = before.indexOf("兼容性");
    const cellBefore = o1[1] ? o1[1].cells[idx] : null;
    const res = __GD.preview.dropColumn(pv, "兼容性");
    const after = __GD.preview.fieldNames(pv);
    const o2 = __GD.preview.toOrders(pv);
    const cellAfter = o2[1] ? o2[1].cells[idx] : null;
    return JSON.stringify({
      before, after, drop: res,
      idx, cellBefore, cellAfter,
      cellsLenSame: o1[1] && o2[1] ? o1[1].cells.length === o2[1].cells.length : null,
      rows: o2.length,
    }, null, 1);
  })()`);
  console.log(out);
  // 再看预览表头：识别信息默认不在、列头有删除按钮
  const ui = await ev(p, `(() => {
    __GONGDAN_ASSIST._openPreview();
    return new Promise(r => setTimeout(() => {
      const root = [...document.querySelectorAll("*")].map(n=>n.shadowRoot).filter(Boolean);
      for (const sr of root) {
        const ths = [...sr.querySelectorAll("thead th")];
        if (!ths.length) continue;
        const box = sr.querySelector(".box");
        if (!box || !box.classList.contains("open")) continue;
        return r(JSON.stringify({
          heads: ths.map(t => (t.querySelector(".hn") || {}).textContent || t.textContent).slice(0, 12),
          hasColX: !!sr.querySelector(".colx"),
          metaToggle: !!sr.querySelector(".metatog"),
          metaShown: ths.some(t => t.textContent === "来源" || t.textContent === "置信度"),
        }));
      }
      return r("no-open-preview");
    }, 500));
  })()`);
  console.log("预览界面:", ui);
  p.close(); process.exit(0);
})();

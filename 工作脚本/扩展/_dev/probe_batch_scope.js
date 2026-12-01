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
  const NS = "__gdstub__:";
  const read = (k) => { try { const v = localStorage.getItem(NS + k); return v == null ? undefined : JSON.parse(v); } catch (e) { return undefined; } };
  const write = (k, v) => { try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch (e) {} };
  window.chrome = window.chrome || {};
  window.chrome.storage = { local: {
    get: (keys) => new Promise((res) => { const out = {}; const list = keys == null ? [] : (Array.isArray(keys) ? keys : (typeof keys === "string" ? [keys] : Object.keys(keys))); for (const k of list) { const v = read(k); if (v !== undefined) out[k] = v; } res(out); }),
    set: (obj) => { for (const k of Object.keys(obj || {})) write(k, obj[k]); return Promise.resolve(); },
    remove: (k) => { try { localStorage.removeItem(NS + k); } catch (e) {} return Promise.resolve(); },
  } };
  window.chrome.runtime = { sendMessage: () => Promise.reject(new Error("no bg")), onMessage: { addListener() {} }, getURL: (p) => p, getManifest: () => ({ version: "x" }), id: "t" };
})();`;
async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
const inject = async (p) => {
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败");
  }
};
(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent("https://vxetable.cn/v3/#/toolbar/api")}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 100; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(4500);
  await inject(p);
  await ev(p, "try{localStorage.clear()}catch(e){}; __GONGDAN_ASSIST.start(); true");
  await sleep(400);
  await ev(p, "__GONGDAN_ASSIST._scan(); true");
  await sleep(1200);
  const a = await ev(p, `(() => { const b = JSON.parse(localStorage.getItem("__gdstub__:collected_batch") || "null"); return JSON.stringify({ scope: b && b.scope, n: b && b.records && b.records.length, cols: b && b.sysMeta ? b.sysMeta.map(c=>c.name) : [] }); })()`);
  console.log("toolbar 页批次:", a);

  // 切到另一个组件（hash 路由，页面不刷新，正是串页的场景）
  await ev(p, "location.hash = '#/button/api'; true");
  await sleep(3500);
  await ev(p, "__GONGDAN_ASSIST._scan(); true");
  await sleep(1200);
  const b = await ev(p, `(() => { const v = JSON.parse(localStorage.getItem("__gdstub__:collected_batch") || "null"); const pv = __GONGDAN_ASSIST._pv(); return JSON.stringify({ scope: v && v.scope, n: v && v.records && v.records.length, cols: __GD.preview.fieldNames(pv) }); })()`);
  console.log("button 页批次:", b);
  const A = JSON.parse(a), B = JSON.parse(b);
  console.log("scope 是否不同:", A.scope !== B.scope, "\n  A=", A.scope, "\n  B=", B.scope);
  p.close(); process.exit(0);
})();

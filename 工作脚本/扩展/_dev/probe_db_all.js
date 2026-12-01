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
  window.chrome = window.chrome || {}; window.chrome.storage = window.chrome.storage || {};
  window.chrome.storage.local = {
    get: (keys) => new Promise((res) => { const out = {}; const list = keys == null ? [] : (Array.isArray(keys) ? keys : (typeof keys === "string" ? [keys] : Object.keys(keys))); for (const k of list) { const v = read(k); if (v !== undefined) out[k] = v; } res(out); }),
    set: (obj) => { for (const k of Object.keys(obj || {})) write(k, obj[k]); return Promise.resolve(); },
    remove: (k) => { try { localStorage.removeItem(NS + k); } catch (e) {} return Promise.resolve(); },
  };
  window.chrome.runtime = { sendMessage: () => Promise.reject(new Error("no bg")), onMessage: { addListener() {} }, getURL: (p) => p, id: "test" };
})();`;
async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const urls = process.argv.slice(2);
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let i = 0; i < urls.length; i++) {
    await p.send("Page.navigate", { url: urls[i] });
    for (let k = 0; k < 80; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
    await sleep(3500);
    await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
    if (i === 0) await ev(p, "try{localStorage.clear()}catch(e){}; true");
    for (const rel of sourceFiles()) {
      const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
      if (r.exceptionDetails) throw new Error(rel + " 注入失败");
    }
    await ev(p, "__GONGDAN_ASSIST.start(); true");
    await sleep(400);
    const st = JSON.parse(await ev(p, `JSON.stringify({ ok: !!__GONGDAN_ASSIST._scan(), n: __GD.preview.stats(__GONGDAN_ASSIST._pv()).total })`));
    console.log(`第 ${i + 1} 页 ${st.ok ? "读到" : "没读到"}，累计 ${st.n}`);
  }
  const out = await ev(p, `(() => {
    const st = __GONGDAN_ASSIST._state;
    const recs = __GD.preview.toOrders(__GONGDAN_ASSIST._pv());
    const names = (st.sysMeta||[]).map(c=>c.name);
    return JSON.stringify({ names, rows: recs.map(r => ({ oid: r.orderId, c: r.cells })) });
  })()`);
  const d = JSON.parse(out);
  console.log("列:", d.names.join(" | "));
  d.rows.forEach((r, i) => console.log(String(i + 1).padStart(2), "oid=" + JSON.stringify(r.oid), "|", r.c.slice(0, 7).join(" ‖ ")));
  p.close(); process.exit(0);
})();

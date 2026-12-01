"use strict";
const fs = require("fs"), path = require("path");
const { CDP } = require("./cdp");
const PORT = process.env.CDP_PORT || "9271";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ver = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8")).version;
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
  window.chrome.runtime = {
    sendMessage: () => Promise.reject(new Error("no bg")),
    onMessage: { addListener() {} },
    getURL: (p) => p,
    getManifest: () => ({ version: "VER_PLACEHOLDER" }),
    id: "test",
  };
})();`.replace("VER_PLACEHOLDER", ver);
async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const url = process.argv[2] || "https://book.douban.com/tag/%E5%B0%8F%E8%AF%B4?start=0&type=T";
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 80; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(2500);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败：" + JSON.stringify(r.exceptionDetails).slice(0, 200));
  }
  await ev(p, "__GONGDAN_ASSIST.start(); true");
  await sleep(600);
  const out = await ev(p, `(() => {
    const host = document.querySelector("#__gongdan_assist_host, [data-gd-host]");
    const roots = [];
    document.querySelectorAll("*").forEach(n => { if (n.shadowRoot) roots.push(n.shadowRoot); });
    for (const r of roots) {
      const v = r.querySelector(".ver");
      const rows = [...r.querySelectorAll(".row .k")].map(x => x.textContent);
      if (v) return JSON.stringify({ ver: v.textContent, rows });
    }
    return JSON.stringify({ ver: null, rows: [] });
  })()`);
  console.log("manifest 版本 :", ver);
  console.log("面板显示    :", out);
  p.close(); process.exit(0);
})();

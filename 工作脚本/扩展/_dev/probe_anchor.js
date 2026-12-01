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
const WRAP = `.vxe-table--body-inner-wrapper, .vxe-table--body`;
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
  const geo = JSON.parse(await ev(p, `(() => { const w = document.querySelector("${WRAP}"); return JSON.stringify({ sh: w.scrollHeight, ch: w.clientHeight }); })()`));

  // 真值：全表一共多少行（按 tr 的行 id 去重）
  const truth = new Set();
  for (let y = 0; y <= geo.sh; y += 300) {
    await ev(p, `(() => { document.querySelector("${WRAP}").scrollTop = ${y}; return 1; })()`);
    await sleep(650);
    const ids = JSON.parse(await ev(p, `(() => JSON.stringify([...document.querySelectorAll(".vxe-table--body tr")].map(t => t.getAttribute("rowid")).filter(Boolean)))()`));
    ids.forEach((i) => truth.add(i));
  }
  await ev(p, `(() => { document.querySelector("${WRAP}").scrollTop = 0; return 1; })()`);
  console.log(`表里一共 ${truth.size} 行（按 rowid 去重，scrollHeight=${geo.sh}）`);

  // 采集：真的慢慢滑
  await ev(p, "try{localStorage.clear()}catch(e){}; __GONGDAN_ASSIST.start(); true");
  await sleep(400);
  await ev(p, "__GONGDAN_ASSIST._openPreview(); true");
  await sleep(2500);
  for (let y = 0; y <= geo.sh; y += 70) {
    await ev(p, `(() => { document.querySelector("${WRAP}").scrollTop = ${y}; return 1; })()`);
    await sleep(130);
  }
  await sleep(2500);
  const got = JSON.parse(await ev(p, `(() => {
    const pv = __GONGDAN_ASSIST._pv();
    const recs = pv.records.filter(r => !r.deleted);
    const anchors = recs.map(r => (r.origin && r.origin.anchor) || "");
    return JSON.stringify({
      records: recs.length,
      withAnchor: anchors.filter(Boolean).length,
      uniqAnchor: new Set(anchors.filter(Boolean)).size,
      scans: __GONGDAN_ASSIST._state.guard ? __GONGDAN_ASSIST._state.guard.status().scans : null,
      sample: recs.slice(0, 3).map(r => ({ a: (r.origin||{}).anchor, rid: r.rid, c: (r.fields||[]).map(f=>f.v).slice(0,3) })),
    }, null, 1);
  })()`));
  console.log(`采集：${got.records} 条，带行 id 的 ${got.withAnchor} 条，行 id 去重 ${got.uniqAnchor} 个，扫描 ${got.scans} 次`);
  console.log("样例：", JSON.stringify(got.sample));
  console.log(`行 id 漏采 ${truth.size - got.uniqAnchor} 行`);
  p.close(); process.exit(0);
})();

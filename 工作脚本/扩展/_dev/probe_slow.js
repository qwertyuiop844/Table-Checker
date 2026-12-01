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
  const geo = JSON.parse(await ev(p, `(() => { const w = document.querySelector("${WRAP}"); return JSON.stringify({ sh: w.scrollHeight, ch: w.clientHeight }); })()`));
  console.log("容器:", geo);

  const readRows = async () => JSON.parse(await ev(p, `(() => {
    const page = __GD.scan.readPage({});
    return JSON.stringify((page.rows || []).map(r => r.map(x => String(x==null?"":x).trim()).join("\\u001f")));
  })()`));

  // 1) 真值：每 340px 停 800ms，并集
  const truth = new Set();
  let shots = 0;
  for (let y = 0; y <= geo.sh; y += 340) {
    await ev(p, `(() => { const w = document.querySelector("${WRAP}"); w.scrollTop = ${y}; return 1; })()`);
    await sleep(800);
    for (const r of await readRows()) truth.add(r);
    if (++shots > 80) break;
  }
  await ev(p, `(() => { document.querySelector("${WRAP}").scrollTop = 0; return 1; })()`);
  console.log(`真值: ${truth.size} 行（${shots} 屏并集）`);

  // 2) 模拟人手慢慢滑：70px / 130ms，全程不停
  await ev(p, "try{localStorage.clear()}catch(e){}; __GONGDAN_ASSIST.start(); true");
  await sleep(400);
  await ev(p, "__GONGDAN_ASSIST._openPreview(); true");
  await sleep(2500);
  console.log("watch:", await ev(p, "JSON.stringify({w: __GONGDAN_ASSIST._state.watch, obs: !!__GONGDAN_ASSIST._state.observer})"));
  await sleep(800);
  for (let y = 0; y <= geo.sh; y += 70) {
    await ev(p, `(() => { const w = document.querySelector("${WRAP}"); w.scrollTop = ${y}; return 1; })()`);
    await sleep(130);
  }
  await sleep(2500);
  const slow = JSON.parse(await ev(p, `(() => {
    const st = __GONGDAN_ASSIST._state;
    return JSON.stringify({ total: __GD.preview.toOrders(__GONGDAN_ASSIST._pv()).length, scans: st.guard ? st.guard.status().scans : null });
  })()`));
  console.log(`慢速连续滚动: 采到 ${slow.total} 条，扫描 ${slow.scans} 次`);

  const got = new Set(JSON.parse(await ev(p, `(() => JSON.stringify(__GD.preview.toOrders(__GONGDAN_ASSIST._pv()).map(o => o.cells.map(x=>String(x==null?"":x).trim()).join("\\u001f"))))()`)));
  const miss = [...truth].filter((k) => !got.has(k));
  console.log(`漏采 ${miss.length} 行，示例：`);
  miss.slice(0, 10).forEach((s) => console.log("   ", s.split("\u001f").slice(0, 3).join(" | ")));
  p.close(); process.exit(0);
})();

/** 在真实页面上跑一遍采集器，看 readPage 到底读出了什么 */
"use strict";
const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = process.env.CDP_PORT || "9271";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}
const STUB = `window.chrome=window.chrome||{};window.chrome.storage=window.chrome.storage||{local:{get:()=>Promise.resolve({}),set:()=>Promise.resolve(),remove:()=>Promise.resolve()}};`;

async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}

(async () => {
  const url = process.argv[2];
  const wait = parseInt(process.argv[3] || "4000", 10);
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let i = 0; i < 60; i++) {
    if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
    await sleep(150);
  }
  await sleep(wait);

  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const code = fs.readFileSync(path.join(EXT, rel), "utf8");
    const r = await p.send("Runtime.evaluate", { expression: code, sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败: " + r.exceptionDetails.text);
  }

  const out = await ev(p, `(() => {
    const r = window.__GD.scan.readPage({});
    return JSON.stringify({
      ok: r.ok,
      why: r.ok ? "" : (r.info && r.info.warnings || []).join(" | "),
      warnings: (r.info && r.info.warnings) || [],
      headerIdx: r.info && r.info.headerIndex,
      headerTexts: r.info && r.info.headerTexts,
      columns: ((r.info && r.info.columnMeta) || []).map(c => c.name + "(" + c.type + ")"),
      n: (r.orders || []).length,
      rows: (r.orders || []).slice(0, 3).map(o => o.fields || o.cells || o),
      detector: r.info && r.info.detector,
    });
  })()`);
  const d = JSON.parse(out);
  console.log("ok      :", d.ok, d.detector || "");
  if (!d.ok) console.log("原因    :", d.why);
  console.log("表头行号:", d.headerIdx);
  console.log("列 (" + d.columns.length + "):", d.columns.join(" | "));
  console.log("记录数  :", d.n);
  console.log("告警    :", d.warnings.join("\n          "));
  console.log("前 3 行 :");
  (d.rows || []).forEach((r, i) => console.log(`  ${i + 1} ${JSON.stringify(r)}`));
  p.close();
})();

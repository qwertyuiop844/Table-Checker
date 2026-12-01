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
  const url = process.argv[2], xlsxPath = process.argv[3], wait = parseInt(process.argv[4] || "4000", 10);
  const b64 = fs.readFileSync(xlsxPath).toString("base64");
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let i = 0; i < 60; i++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(wait);
  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败: " + r.exceptionDetails.text);
  }
  const out = await ev(p, `(async () => {
    const B64 = ${JSON.stringify(b64)};
    const bin = atob(B64); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const wb = await __GD.xlsx.read(arr.buffer);
    const sheet = wb.sheets.find(s => s.state !== "hidden") || wb.sheets[0];
    const model = __GD.workbook.modelSheet(sheet);
    const page = __GD.scan.readPage({});
    const sys = page.info.columnMeta || [];
    const mapping = __GD.mapping.infer(sys, model, {});
    return JSON.stringify({
      scanOk: page.ok,
      sysCols: sys.map(c => c.name + "/" + c.type),
      sysRows: page.orders.length,
      ledCols: model.columns.map(c => c.name + "/" + (c.type||"") + "/" + c.kind + "/filled=" + c.filled),
      ledRows: model.records.length,
      ledKey: model.keyGuess ? { ci: model.keyGuess.ci, name: model.columns[model.keyGuess.ci] && model.columns[model.keyGuess.ci].name } : null,
      mapKeys: Object.keys(mapping),
      mapFields: (mapping.fields || []).map(f => ({ sys: f.sysName, led: f.ledName, ci: f.ledCi, how: f.how, key: !!f.isKey })),
      mapKey: mapping.key || null,
      mapWarn: mapping.warnings || [],
    });
  })()`);
  const d = JSON.parse(out);
  console.log("scanOk :", d.scanOk, " 页面", d.sysRows, "行");
  console.log("页面列 :", d.sysCols.join(" | "));
  console.log("台账列 :", d.ledCols.join(" | "));
  console.log("台账行 :", d.ledRows, " 台账键:", JSON.stringify(d.ledKey));
  console.log("mapping 顶层键:", (d.mapKeys || []).join(","));
  console.log("配对:");
  (d.mapFields || []).forEach(f => console.log("   " + (f.key ? "★" : " ") + " sys=" + f.sys + "  led=" + f.led + "  how=" + f.how));
  console.log("key:", JSON.stringify(d.mapKey));
  if ((d.mapWarn||[]).length) console.log("告警:", d.mapWarn.join(" | "));
  p.close();
})();

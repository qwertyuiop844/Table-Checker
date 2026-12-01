/**
 * case_run.js —— 在真实页面上跑完整核对链路
 *
 * 用法：node case_run.js <url> <台账.xlsx> [等待ms]
 */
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
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text);
  }
  return r.result.value;
}

(async () => {
  const url = process.argv[2];
  const xlsxPath = process.argv[3];
  const wait = parseInt(process.argv[4] || "4000", 10);
  const b64 = fs.readFileSync(xlsxPath).toString("base64");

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

  const expr = `(async () => {
    const B64 = ${JSON.stringify(b64)};
    const bin = atob(B64);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const wb = await __GD.xlsx.read(arr.buffer);
    const sheet = wb.sheets.find(s => s.state !== "hidden") || wb.sheets[0];
    const model = __GD.workbook.modelSheet(sheet);

    const page = __GD.scan.readPage({});
    if (!page.ok) return JSON.stringify({ stage: "scan", err: (page.info && page.info.warnings || []).join(" | ") });

    const sysMeta = (page.info.columnMeta || []);
    const mapping = __GD.mapping.infer(sysMeta, model, {});
    const res = __GD.engine.run({
      records: page.orders,
      sysCols: sysMeta,
      ledModel: model,
      mapping,
      opts: {},
    });

    return JSON.stringify({
      stage: "ok",
      ledger: { name: model.name, cols: model.columns.map(c => c.name), rows: model.records.length, warnings: model.warnings },
      sys: { cols: sysMeta.map(c => c.name), rows: page.orders.length, warnings: page.info.warnings },
      pairs: mapping.fields.filter(f => f.ledCi != null).map(f => f.sysName + " ↔ " + f.ledName + " (" + f.how + ")"),
      unmatchedSys: mapping.fields.filter(f => f.ledCi == null && f.sysName).map(f => f.sysName),
      stats: res.stats,
      diffs: res.diffs.map(d => ({
        type: d.type, kind: d.kind, title: d.title,
        fields: (d.fieldDiffs || []).map(x => x.name + ": " + JSON.stringify(x.sys) + " vs " + JSON.stringify(x.led)),
        note: d.note || "",
      })),
      warnings: res.warnings,
    });
  })()`;

  const raw = await ev(p, expr);
  const d = JSON.parse(raw);
  if (d.err) { console.log("失败:", d.err); p.close(); return; }

  console.log("=== 台账 ===");
  console.log("  " + d.ledger.name + " : " + d.ledger.rows + " 行 / " + d.ledger.cols.length + " 列");
  console.log("  列: " + d.ledger.cols.join(" | "));
  console.log("=== 页面 ===");
  console.log("  " + d.sys.rows + " 行 / " + d.sys.cols.length + " 列");
  console.log("  列: " + d.sys.cols.slice(0, 12).join(" | ") + (d.sys.cols.length > 12 ? " ...(共" + d.sys.cols.length + ")" : ""));
  console.log("=== 列配对 ===");
  d.pairs.forEach(x => console.log("  " + x));
  if (d.unmatchedSys.length) console.log("  未配: " + d.unmatchedSys.join(" | "));
  console.log("=== 结果 ===");
  console.log("  字段不符 " + d.stats.fieldError + " / 漏录 " + d.stats.missingInLedger + " / 忘删 " + d.stats.extraInLedger + " / 重复 " + d.stats.duplicate + " / 写法不同 " + (d.stats.formatOnly || 0));
  console.log("=== 差异明细 ===");
  if (!d.diffs.length) console.log("  （无差异）");
  d.diffs.slice(0, 25).forEach((x, i) => {
    console.log(`  ${i + 1}. [${x.kind}] ${x.title}`);
    if (x.fields && x.fields.length) console.log("      " + x.fields.join("\n      "));
    if (x.note) console.log("      备注: " + x.note);
  });
  if (d.diffs.length > 25) console.log("  ... 另有 " + (d.diffs.length - 25) + " 条");
  p.close();
})();

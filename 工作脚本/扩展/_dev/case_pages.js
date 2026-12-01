/**
 * case_pages.js —— 分页站点（豆瓣那种点下一页整页刷新）多页累计采集 + 核对
 * 用法: node case_pages.js "<台账.xlsx>" <url1> <url2> ...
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
// 存储垫片用 localStorage 兜底，这样"整页刷新"以后还能读回来（和真实扩展一样）
const STUB = `(() => {
  if (window.__stubReady) return;
  window.__stubReady = 1;
  const NS = "__gdstub__:";
  const read = (k) => { try { const v = localStorage.getItem(NS + k); return v == null ? undefined : JSON.parse(v); } catch (e) { return undefined; } };
  const write = (k, v) => { try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch (e) {} };
  window.chrome = window.chrome || {};
  window.chrome.storage = window.chrome.storage || {};
  window.chrome.storage.local = {
    get: (keys) => new Promise((res) => {
      const out = {};
      const list = keys == null ? [] : (Array.isArray(keys) ? keys : (typeof keys === "string" ? [keys] : Object.keys(keys)));
      for (const k of list) { const v = read(k); if (v !== undefined) out[k] = v; }
      res(out);
    }),
    set: (obj) => { for (const k of Object.keys(obj || {})) write(k, obj[k]); return Promise.resolve(); },
    remove: (k) => { try { localStorage.removeItem(NS + k); } catch (e) {} return Promise.resolve(); },
  };
  window.chrome.runtime = { sendMessage: () => Promise.reject(new Error("no bg")), onMessage: { addListener() {} }, getURL: (p) => p, id: "test" };
})();`;

async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text);
  }
  return r.result.value;
}

(async () => {
  const xlsxPath = process.argv[2];
  const urls = process.argv.slice(3);
  const b64 = fs.readFileSync(xlsxPath).toString("base64");

  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");

  for (let i = 0; i < urls.length; i++) {
    await p.send("Page.navigate", { url: urls[i] });
    for (let k = 0; k < 80; k++) {
      if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
      await sleep(150);
    }
    await sleep(3500);
    await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
    if (i === 0) await ev(p, "try{localStorage.clear()}catch(e){}; true");
    for (const rel of sourceFiles()) {
      const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
      if (r.exceptionDetails) throw new Error(rel + " 注入失败: " + ((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || ""));
    }
    await ev(p, "__GONGDAN_ASSIST.start(); true");
    await sleep(400);
    const st = JSON.parse(await ev(p, `JSON.stringify({
      ok: !!__GONGDAN_ASSIST._scan(),
      n: __GD.preview.stats(__GONGDAN_ASSIST._pv()).total,
      cols: (__GONGDAN_ASSIST._state.sysMeta||[]).map(c=>c.name)
    })`));
    console.log(`第 ${i + 1} 页 : ${st.ok ? "读到" : "没读到"}  累计 ${st.n} 条` + (i === 0 ? "  列: " + st.cols.join(" | ") : ""));
  }

  const res = await ev(p, `(async () => {
    const B64 = ${JSON.stringify(b64)};
    const bin = atob(B64); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const wb = await __GD.xlsx.read(arr.buffer);
    const model = __GD.workbook.modelSheet(wb.sheets.find(s => s.state !== "hidden") || wb.sheets[0]);
    const st = __GONGDAN_ASSIST._state;
    const recs = __GD.preview.toOrders(__GONGDAN_ASSIST._pv());
    const mapping = __GD.mapping.infer(st.sysMeta, model, {});
    const out = { recN: recs.length, ledRows: model.records.length,
      ledCols: model.columns.map(c=>c.name),
      pairs: (mapping.fields||[]).map(f=>f.sysName+" ↔ "+(f.ledName||"（无）")+(f.isKey?" [键]":"")),
      keyMode: mapping.keyMode };
    try {
      const r = __GD.engine.run({ records: recs, sysCols: st.sysMeta, ledModel: model, mapping, opts: {} });
      out.stats = r.stats;
      out.diffs = r.diffs.map(d => ({ type:d.type, kind:d.kind, msg:d.message||"", orderId:d.orderId||"",
        fields:(d.fields||[]).map(x=>(x.header||x.name)+": 网页「"+String(x.systemValue)+"」 台账「"+String(x.ledgerValue)+"」"),
        note:d.ruleNote||"" }));
    } catch (e) { out.err = String(e && e.message || e); }
    return JSON.stringify(out);
  })()`);
  const d = JSON.parse(res);
  console.log("\n=== 台账 ===");
  console.log("  " + d.ledRows + " 行 / " + d.ledCols.length + " 列: " + d.ledCols.join(" | "));
  console.log("=== 列配对 ===");
  (d.pairs || []).forEach(x => console.log("  " + x));
  if (d.err) { console.log("=== 引擎报错 ===\n  " + d.err); p.close(); return; }
  console.log("=== 统计 ===（参与核对 " + d.recN + " 条）");
  console.log(`  字段不符 ${d.stats.fieldError} / 漏录 ${d.stats.missingInLedger} / 忘删 ${d.stats.extraInLedger} / 重复 ${d.stats.duplicate} / 写法不同 ${d.stats.formatOnly} / 待确认 ${d.stats.unmatched}`);
  console.log("=== 差异明细 ===");
  if (!d.diffs.length) console.log("  （无差异）");
  d.diffs.forEach((x, i) => {
    console.log(`  ${i + 1}. [${x.kind}] ${x.orderId} ${x.msg}`);
    (x.fields || []).forEach(f => console.log("      " + f));
  });
  p.close();
})();

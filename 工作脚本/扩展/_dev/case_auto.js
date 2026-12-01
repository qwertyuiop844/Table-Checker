/**
 * case_auto.js —— 打开真实页面，模拟用户逐屏滚动，累积采集，再与台账核对
 *
 * 用法: node case_auto.js <url> <台账.xlsx> [maxSteps]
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
const STUB = `window.chrome=window.chrome||{};window.chrome.storage=window.chrome.storage||{local:{get:()=>Promise.resolve({}),set:()=>Promise.resolve(),remove:()=>Promise.resolve()}};window.chrome.runtime={sendMessage:()=>Promise.reject(new Error("no bg")),onMessage:{addListener(){}},getURL:(p)=>p,id:"test"};`;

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
  const maxSteps = parseInt(process.argv[4] || "40", 10);
  const b64 = fs.readFileSync(xlsxPath).toString("base64");

  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let i = 0; i < 80; i++) {
    if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
    await sleep(150);
  }
  await sleep(4500);

  await p.send("Runtime.evaluate", { expression: STUB, sourceURL: "stub.js" });
  for (const rel of sourceFiles()) {
    const r = await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(EXT, rel), "utf8"), sourceURL: rel });
    if (r.exceptionDetails) throw new Error(rel + " 注入失败: " + (r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  }
  await ev(p, "__GONGDAN_ASSIST.start(); true");
  await sleep(600);

  // 第一屏
  const first = await ev(p, "JSON.stringify({ok:!!__GONGDAN_ASSIST._scan(), n:__GD.preview.stats(__GONGDAN_ASSIST._pv()).total, cols:(__GONGDAN_ASSIST._state.sysMeta||[]).map(c=>c.name)})");
  const f = JSON.parse(first);
  console.log("第 1 屏 :", f.ok ? "读到" : "没读到", " 记录", f.n, " 列", f.cols.length);
  if (f.cols.length) console.log("  列名:", f.cols.join(" | "));

  // 找可滚动的容器（表体）与文档
  const scroller = await ev(p, `(() => {
    const all = [...document.querySelectorAll("*")];
    let best = null;
    for (const el of all) {
      const st = getComputedStyle(el);
      if (!/auto|scroll/.test(st.overflowY)) continue;
      const diff = el.scrollHeight - el.clientHeight;
      if (diff < 60) continue;
      if (!best || diff > best.diff) best = { diff, cls: (el.className||"").toString().slice(0,40) };
    }
    const docDiff = document.documentElement.scrollHeight - window.innerHeight;
    return JSON.stringify({ best, docDiff });
  })()`);
  const sc = JSON.parse(scroller);
  console.log("可滚动:", sc.best ? sc.best.cls + " 余 " + sc.best.diff + "px" : "无内层", " 文档余", sc.docDiff);

  // 逐屏滚动 + 采集
  let last = f.n, still = 0;
  for (let step = 1; step <= maxSteps; step++) {
    const moved = await ev(p, `(() => {
      const all = [...document.querySelectorAll("*")];
      let best = null;
      for (const el of all) {
        const st = getComputedStyle(el);
        if (!/auto|scroll/.test(st.overflowY)) continue;
        const diff = el.scrollHeight - el.clientHeight;
        if (diff < 60) continue;
        if (!best || diff > best.diff) best = { el, diff };
      }
      let did = false;
      if (best) {
        const before = best.el.scrollTop;
        best.el.scrollTop = Math.min(best.el.scrollTop + Math.max(120, best.el.clientHeight * 0.7), best.el.scrollHeight);
        did = best.el.scrollTop !== before;
      }
      if (!did && window.scrollY + window.innerHeight < document.documentElement.scrollHeight - 4) {
        window.scrollBy(0, Math.max(120, window.innerHeight * 0.7));
        did = true;
      }
      return did;
    })()`);
    if (!moved) break;
    await sleep(480);
    const st = JSON.parse(await ev(p, `JSON.stringify({ok:!!__GONGDAN_ASSIST._scan(), n: __GD.preview.stats(__GONGDAN_ASSIST._pv()).total})`));
    const grew = st.n > last;
    console.log(`  第 ${String(step + 1).padStart(2)} 屏 : ${st.ok ? "读到" : "没读到"}  累计 ${st.n}` + (grew ? "" : "  （没增加）"));
    if (st.n === last) { still++; if (still >= 4) { console.log("  连续 4 屏没增加，停止"); break; } }
    else { still = 0; last = st.n; }
  }

  const sum = JSON.parse(await ev(p, `JSON.stringify({
    n: __GD.preview.stats(__GONGDAN_ASSIST._pv()).total,
    cols: (__GONGDAN_ASSIST._state.sysMeta||[]).map(c=>c.name),
    rounds: __GONGDAN_ASSIST._state.rounds,
    warn: __GONGDAN_ASSIST._state.pageWarnings || [],
    sample: __GD.preview.toOrders(__GONGDAN_ASSIST._pv()).slice(0,3).map(r=> (r.fields||[]).map(f=>f.k+"="+f.v).join(" | "))
  })`));
  console.log("\n=== 采集汇总 ===");
  console.log("累计记录:", sum.n, " 列数:", sum.cols.length, " 轮次:", sum.rounds);
  console.log("列名:", sum.cols.join(" | "));
  if (sum.warn.length) console.log("告警:", sum.warn.join(" / "));
  sum.sample.forEach((s, i) => console.log(`  样例${i + 1}: ${String(s).slice(0, 160)}`));

  // ---- 与台账核对 ----
  const res = await ev(p, `(async () => {
    const B64 = ${JSON.stringify(b64)};
    const bin = atob(B64); const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    const wb = await __GD.xlsx.read(arr.buffer);
    const sheet = wb.sheets.find(s => s.state !== "hidden") || wb.sheets[0];
    const model = __GD.workbook.modelSheet(sheet);
    const st = __GONGDAN_ASSIST._state;
    const mapping = __GD.mapping.infer(st.sysMeta, model, {});
    const out = { led: { cols: model.columns.map(c=>c.name), rows: model.records.length, key: model.keyGuess },
                  pairs: (mapping.fields||[]).map(f=>f.sysName+" ↔ "+(f.ledName||"（无）")+(f.isKey?" [键]":"")),
                  key: mapping.key || null };
    try {
      const pv = __GONGDAN_ASSIST._pv();
      const recs = __GD.preview.toOrders(pv);
      out.recN = recs.length;
      const r = __GD.engine.run({ records: recs, sysCols: st.sysMeta, ledModel: model, mapping, opts: {} });
      out.stats = r.stats;
      out.diffs = r.diffs.map(d => ({ type:d.type, kind:d.kind, msg:d.message||"",
        orderId: d.orderId||"",
        fields: (d.fields||[]).map(x=>(x.header||x.name)+": 网页「"+String(x.systemValue)+"」 台账「"+String(x.ledgerValue)+"」"),
        note: d.ruleNote||"" }));
    } catch (e) { out.err = String(e && e.message || e); }
    return JSON.stringify(out);
  })()`);
  const d = JSON.parse(res);
  console.log("\n=== 台账 ===");
  console.log("  " + d.led.rows + " 行 / " + d.led.cols.length + " 列 | 键推断: " + JSON.stringify(d.led.key));
  console.log("  列: " + d.led.cols.join(" | "));
  console.log("=== 列配对 ===");
  (d.pairs || []).forEach(x => console.log("  " + x));
  if (d.err) { console.log("=== 引擎报错 ===\n  " + d.err); p.close(); return; }
  console.log("=== 统计 ===（参与核对 " + d.recN + " 条）");
  console.log(`  字段不符 ${d.stats.fieldError} / 漏录 ${d.stats.missingInLedger} / 忘删 ${d.stats.extraInLedger} / 重复 ${d.stats.duplicate} / 写法不同 ${d.stats.formatOnly}`);
  const show = d.diffs.filter(x => x.type !== "extra_in_ledger");
  console.log("=== 差异明细（不含「台账有页面没有」）===");
  if (!show.length) console.log("  （无差异）");
  show.slice(0, 20).forEach((x, i) => {
    console.log(`  ${i + 1}. [${x.kind}] ${x.orderId} ${x.msg}`);
    (x.fields || []).forEach(f => console.log("      " + f));
    if (x.note) console.log("      备注: " + x.note);
  });
  if (show.length > 20) console.log("  ... 另有 " + (show.length - 20) + " 条");
  p.close();
})();

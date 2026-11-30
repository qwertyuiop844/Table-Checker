/**
 * e2e_extract.js —— 在真实 Edge 里验证采集层（卡片 / 键值区 / 拆表 / 内联输入框）
 *
 * 单元测试只能证明"纯逻辑对不对"，证明不了"在真实 DOM 上找不找得到"。
 * 这一组用真实浏览器、真实布局跑，读的是 GD.scan.readPage 的真实输出。
 *
 * 前置：
 *   1. python -m http.server 8765（在 _dev 目录里）
 *   2. python mkdevext.py 生成 _dev/devext
 *   3. Edge 以调试端口启动并加载 devext
 *
 * 用法：node e2e_extract.js [调试端口]
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = Number(process.argv[2] || 9251);
const BASE = "http://127.0.0.1:8765";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(cond, msg, extra) {
  if (cond) {
    pass++;
    console.log("  ✓ " + msg);
  } else {
    fail++;
    console.log("  ✗ " + msg + (extra === undefined ? "" : "  → " + JSON.stringify(extra)));
  }
}

/**
 * 采集层需要的文件，按 background.js 的注入顺序读出来。
 * 只取 core + page/extract + scan/pager/stability，不含 ui.js/main.js
 * （那两个依赖 chrome.storage 和面板宿主，采集层用不到）。
 */
function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  if (!m) throw new Error("background.js 里没找到 FILES");
  const all = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  return all.filter((f) => !/page\/(ui|main)\.js$/.test(f));
}

/** 开一个新页签并连上它 */
async function openPage(url) {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  const target = await res.json();
  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  // 等页面真的加载完再注入：否则可能注进还没建好的执行上下文里，
  // 表现就是"注了但 window.__GD 还是空的"。
  for (let i = 0; i < 40; i++) {
    const ready = await ev(p, "document.readyState").catch(() => "");
    if (ready === "complete") break;
    await sleep(150);
  }
  return p;
}

async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
  return r.result.value;
}

/** 把正式源码按注入顺序灌进页面 */
async function inject(p) {
  const files = sourceFiles();
  for (const rel of files) {
    const code = fs.readFileSync(path.join(EXT, rel), "utf8");
    const r = await p.send("Runtime.evaluate", { expression: code, sourceURL: rel });
    if (r.exceptionDetails) {
      throw new Error(`${rel} 注入失败：${r.exceptionDetails.text}`);
    }
  }
  return files.length;
}

(async () => {
  const files = sourceFiles();
  console.log(`准备注入 ${files.length} 个正式源码文件（不含 ui/main）`);

  // ---------------------------------------------------------- 1. 卡片列表
  console.log("\n[1] 卡片式工单列表（mock-cards.html）");
  {
    const p = await openPage(`${BASE}/mock-cards.html`);
    await inject(p);
    await sleep(300);

    const r = await ev(p, "(() => { const r = window.__GD.scan.readPage(); return {ok:r.ok, kind:r.info.kind, n:r.orders.length, expected:r.info.expected, ids:r.orders.map(o=>o.cells ? o.cells[0] : o.orderId), region:r.info.region, conf:r.info.conf}; })()");
    ok(r.ok, "卡片页能读出数据", r);
    ok(r.kind === "card", "识别来源是 card 探测器", { kind: r.kind });
    ok(r.n === 6, "6 张卡片 = 6 条记录", { n: r.n });
    ok(r.ids.includes("12345-0921") && r.ids.includes("12345-0926"), "编号读全（首尾都在）", r.ids);
    ok(r.region && r.region.length > 0, "带来源区域名", { region: r.region });
    ok(r.conf > 0.6 && r.conf <= 0.9, "置信度在卡片区间", { conf: r.conf });

    const pg = await ev(p, "(() => { const d = window.__GD.pager.detect(); return {hasNext: !!d.next, disabled: d.next && d.next.disabled, pages: d.pages, total: d.total, text: d.next && d.next.text}; })()");
    ok(pg.hasNext && pg.disabled === false, "认出「下一页」且判断为可用", pg);
    ok(pg.total === 137 && pg.pages === 13, "读出共 137 条 / 13 页", pg);
    p.close();
  }

  // ---------------------------------------------------------- 2. 键值详情区
  console.log("\n[2] 工单详情（mock-kv.html）");
  {
    const p = await openPage(`${BASE}/mock-kv.html`);
    await inject(p);
    await sleep(300);

    const r = await ev(p, "(() => { const r = window.__GD.scan.readPage(); return {ok:r.ok, kind:r.info.kind, n:r.orders.length, cells:r.orders[0] ? r.orders[0].cells : []}; })()");
    ok(r.ok, "详情页能读出 1 条", r);
    ok(r.kind === "kv", "识别来源是 kv 探测器", { kind: r.kind });
    ok(r.n === 1, "只读出 1 条（详情页没有列表）", { n: r.n });
    ok(r.cells.includes("王志强") && r.cells.includes("12345-0923"), "字段值读全", r.cells);
    p.close();
  }

  // ---------------------------------------------------------- 3. 拆成两张表
  console.log("\n[3] 列表被拆成两张表（mock-split-tables.html）");
  {
    const p = await openPage(`${BASE}/mock-split-tables.html`);
    await inject(p);
    await sleep(300);

    const r = await ev(p, "(() => { const r = window.__GD.scan.readPage(); return {ok:r.ok, n:r.orders.length, extra:r.info.mergedExtra, ids:r.orders.map(o=>o.cells ? o.cells[0] : o.orderId), warn:(r.info.warnings||[]).join(' | ')}; })()");
    ok(r.ok, "拆表页能读出数据", r);
    ok(r.n === 6, "两张表共 6 条（不是只读第一张的 3 条）", { n: r.n });
    ok(r.extra === 3, "接回续表 3 行", { extra: r.extra });
    ok(r.ids.includes("12345-0926"), "第二张表的最后一条读到了", r.ids);
    ok(/拆成了/.test(r.warn), "给出「列表被拆成两张表」的提示", { warn: r.warn });
    p.close();
  }

  // ---------------------------------------------------------- 4. 单元格里是输入框
  console.log("\n[4] 可编辑表格（mock-edit-table.html）");
  {
    const p = await openPage(`${BASE}/mock-edit-table.html`);
    await inject(p);
    await sleep(300);

    const r = await ev(p, "(() => { const r = window.__GD.scan.readPage(); return {ok:r.ok, n:r.orders.length, first:r.orders[0] ? r.orders[0].cells : []}; })()");
    ok(r.ok, "可编辑表格能读出数据", r);
    ok(r.n === 3, "3 行都读到", { n: r.n });
    ok(r.first.includes("市政管理处") && r.first.includes("已办结"), "读到控件里的实际值（不是空串）", r.first);
    p.close();
  }

  console.log("\n----------------------------------------");
  console.log(`真实页面验证：通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) process.exit(1);
})().catch((e) => {
  console.error("E2E_FAIL " + (e && e.message));
  process.exit(1);
});

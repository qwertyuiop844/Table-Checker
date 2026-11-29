// 真实页面 × 真实台账 的端到端核对：
//   1) 在已打开的同花顺页面上注入扩展的读表逻辑，取 rows；
//   2) 读本地 xlsx（用户的真实台账）；
//   3) 走列配对 + reconcile，看两侧到底差在哪。
//   node f10_e2e.js 9231 "示例数据/表头冻结+左右滑动翻页+全部.xlsx"
const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const SRC = path.join(__dirname, "..", "src");
const FILES = ["core/normalize.js", "core/ledger.js", "core/columns.js", "page/scan.js"];

(async () => {
  const port = process.argv[2] || 9231;
  const xlsxPath = process.argv[3] || "../../../生成产物/示例数据/表头冻结+左右滑动翻页+全部.xlsx";

  // ---- 1) 页面侧 ----
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const tab = list.find((x) => x.type === "page" && x.url.includes("10jqka"));
  const p = await new CDP(tab.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  for (const f of FILES) {
    await p.send("Runtime.evaluate", { expression: fs.readFileSync(path.join(SRC, f), "utf8"), returnByValue: true });
  }
  const r = await p.send("Runtime.evaluate", {
    expression: `JSON.stringify({ rows: __GD.scan.readPage().rows, info: __GD.scan.readPage().info })`,
    returnByValue: true,
  });
  const page = JSON.parse(r.result.value);
  console.log(`页面：${page.rows.length} 行，表头在第 ${page.info.headerIndex + 1} 行，键列「${page.info.keyColumnName}」，拼接=${!!page.info.stitched}`);

  // ---- 2) 台账侧 ----
  require(path.join(SRC, "core/normalize.js"));
  const ledgerCore = require(path.join(SRC, "core/ledger.js"));
  const columns = require(path.join(SRC, "core/columns.js"));
  const xlsx = require(path.join(SRC, "core/xlsx.js"));
  const reconcile = require(path.join(SRC, "core/reconcile.js"));

  const buf = fs.readFileSync(path.resolve(__dirname, xlsxPath));
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const { sheets } = await xlsx.read(ab);
  const ledParsed = ledgerCore.parseRows(sheets[0].rows, { source: "ledger" });
  console.log(`台账：${ledParsed.orders.length} 条，键列「${ledParsed.keyColumnName}」`);

  // ---- 3) 配对 ----
  const sysMeta = columns.columnMeta(page.rows, page.info.headerIndex);
  const ledMeta = columns.columnMeta(sheets[0].rows, ledParsed.headerIndex);
  const pairs = columns.pairColumns(sysMeta, ledMeta, {
    sysKeyCi: page.info.keyColumn,
    ledKeyCi: ledParsed.keyColumn,
  });
  console.log("\n列配对（前 10）：");
  pairs.pairs.slice(0, 10).forEach((x) => console.log(`  ${x.sysName}  ↔  ${x.ledName}   [${x.how}]`));
  console.log(`  共 ${pairs.pairs.length} 对；系统侧没配上 ${pairs.sysOnly.length} 列，台账侧没配上 ${pairs.ledOnly.length} 列`);

  // ---- 4) 比对 ----
  const pageOrders = ledgerCore.parseRows(page.rows, { source: "system", scanLimit: 10 }).orders;
  const res = reconcile.reconcile(pageOrders, ledParsed.orders, {
    columnPairs: pairs.pairs,
    pageDone: true,
  });
  console.log("\n比对结果：");
  console.log("  只在一侧：", (res.onlyInSystem || []).length, "漏录 /", (res.onlyInLedger || []).length, "忘删");
  console.log("  内容不一致：", (res.mismatched || []).length);
  (res.onlyInSystem || []).slice(0, 5).forEach((o) => console.log("   漏录:", o.orderId));
  (res.onlyInLedger || []).slice(0, 5).forEach((o) => console.log("   忘删:", o.orderId));
  (res.mismatched || []).slice(0, 5).forEach((m) => {
    console.log("   不一致:", (m.system && m.system.orderId) || (m.ledger && m.ledger.orderId),
      JSON.stringify((m.diffs || []).slice(0, 3)));
  });
  process.exit(0);
})();

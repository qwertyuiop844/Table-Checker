// 只读探针：在任意已打开的页面上注入扩展的读表逻辑，把 readPage() 的结果打出来。
// 用途：拿真实网站当回归样本，不依赖面板交互。
//   node page_probe.js 9231 [url片段]
const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const SRC = path.join(__dirname, "..", "src");
const FILES = [
  "core/normalize.js",
  "core/ledger.js",
  "core/columns.js",
  "page/scan.js",
];

(async () => {
  const port = process.argv[2] || 9231;
  const frag = process.argv[3] || "";
  const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const tab = list.find((x) => x.type === "page" && x.url.includes(frag));
  if (!tab) {
    console.log("没找到标签页。现有：");
    list.filter((x) => x.type === "page").forEach((x) => console.log("  " + x.url));
    process.exit(1);
  }
  const p = await new CDP(tab.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");

  for (const f of FILES) {
    const code = fs.readFileSync(path.join(SRC, f), "utf8");
    const r = await p.send("Runtime.evaluate", { expression: code, returnByValue: true });
    if (r.exceptionDetails) {
      console.log("注入失败:", f, r.exceptionDetails.text);
      process.exit(1);
    }
  }

  const expr = `
  (() => {
    const res = __GD.scan.readPage();
    const info = res.info || {};
    const head = info.headerTexts && info.headerTexts.byIndex ? info.headerTexts.byIndex : {};
    const pairs = Object.keys(head).map(k => head[k]).filter(Boolean);
    return JSON.stringify({
      ok: res.ok,
      stitched: !!info.stitched,
      rows: res.rows.length,
      orders: res.orders.length,
      headerIndex: info.headerIndex,
      headers: pairs.slice(0, 12),
      keyColumn: info.keyColumn,
      keyColumnName: info.keyColumnName,
      cols: (info.columnMeta || []).length,
      first: (res.orders[0] || null) && { id: res.orders[0].orderId, cells: (res.orders[0].cells || []).slice(0, 8) },
      last: (res.orders[res.orders.length - 1] || null) && res.orders[res.orders.length - 1].orderId,
      warns: info.warnings,
    }, null, 1);
  })()`;

  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true });
  if (r.exceptionDetails) console.log("执行出错:", JSON.stringify(r.exceptionDetails).slice(0, 500));
  else console.log(r.result.value);
  process.exit(0);
})();

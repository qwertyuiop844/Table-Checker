/**
 * e2e_finance.js —— 在真浏览器里选这份财务表，看面板说什么
 *
 * 用户卡住的地方就是界面：选完文件，面板弹一句"这份表里没认出表头"。
 * 单元测试只能证明函数对了，还得确认面板上的字也对了、且没崩。
 *
 * 用法：node e2e_finance.js 9224
 */

"use strict";

const path = require("path");
const assert = require("assert");
const { CDP } = require("./cdp");

const PORT = process.argv[2] || 9224;
const LEDGER = path.resolve(__dirname, "台账_财务指标.xlsx");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((t) => t.type === "page" && t.url.includes("mock-gongdan"));
  if (!target) throw new Error("没找到测试页");

  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2600);

  const ev = async (expr) =>
    (await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

  const sr = (sel) => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(sel)})`;
  const clickAt = async (sel) => {
    const pt = await ev(`(()=>{const r=${sr(sel)}.getBoundingClientRect();
      return {x:Math.round(r.x+r.width/2), y:Math.round(r.y+r.height/2)};})()`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await p.send("Input.dispatchMouseEvent", {
        type, x: pt.x, y: pt.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1,
      });
    }
  };

  const chooser = p.waitFor("Page.fileChooserOpened", 6000);
  await clickAt(".mini-btn");
  const o = await chooser;
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: o.backendNodeId });
  await sleep(1800);

  // 面板上「台账」那一行的文字
  const rows = await ev(`Array.from(${sr(".row")}.parentNode.querySelectorAll(".row")).map(r=>r.textContent.trim())`);
  console.log("面板各行：");
  rows.forEach((r) => console.log("  ·", r));

  const all = rows.join(" | ");
  assert.ok(!all.includes("没认出表头"), "还是报没认出表头");
  assert.ok(/13\s*条/.test(all), `面板没显示 13 条：${all}`);
  assert.ok(all.includes("科目"), `没显示对齐键：${all}`);

  // 「比对」那一行：页面是工单表、台账是财务表，应该明确说对不上，而不是瞎配
  const cmpText = await ev(`${sr(".row:nth-child(3) .v")}.textContent`);
  console.log("比对行：", cmpText);

  console.log("\n✓ 面板正常读入这份财务表，13 条，没有报错");
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});

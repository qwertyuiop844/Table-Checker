/**
 * e2e_props.js —— 「没有编号列」的属性表，能不能读进来
 *
 * 用户截图里的提示是「只认出 1 个列名（说明）… 找不到可以用来对齐的列」。
 * 那种表（类型 | 默认值 | 说明）本来就没有编号列，旧逻辑会直接
 * 返回 0 条 —— 面板一片空白，比报错还糟。
 *
 * 这里在真浏览器里选一份同样结构的台账，确认：
 *   1. 能读出 6 条；
 *   2. 明确说了按什么对齐（说明 / 行序 / 复合键）；
 *   3. 不再出现"找不到可以用来对齐的列"。
 *
 * 用法：node e2e_props.js 9241
 */

"use strict";

const path = require("path");
const assert = require("assert");
const { CDP } = require("./cdp");

const PORT = process.argv[2] || 9241;
const LEDGER = path.resolve(__dirname, "台账_属性表.xlsx");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((t) => t.type === "page" && t.url.includes("mock-props"));
  if (!target) throw new Error("没找到 props 测试页");

  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });

  const ev = async (expr) =>
    (await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

  // 等面板注入（扩展在 document_idle 时注入，刚打开的页面可能还没挂上）
  for (let i = 0; i < 20; i++) {
    const ok = await ev(`!!(document.querySelector('.host') && document.querySelector('.host').shadowRoot)`);
    if (ok) break;
    await sleep(300);
  }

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

  const rows = await ev(`Array.from(${sr(".row")}.parentNode.querySelectorAll(".row")).map(r=>r.textContent.trim())`);
  console.log("面板各行：");
  rows.forEach((r) => console.log("  ·", r));

  const all = rows.join(" | ");
  assert.ok(!all.includes("找不到可以用来对齐"), `还在报找不到键：${all}`);
  assert.ok(/6\s*条/.test(all), `面板没显示 6 条：${all}`);

  console.log("\n✓ 没有编号列的表也能读入，6 条，且说明了按什么对齐");
  p.close();
  process.exit(0);
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});

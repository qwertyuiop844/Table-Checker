/**
 * panel_test.js —— 面板挡按钮的回归测试
 *
 * 用户报的现象：面板固定占满一屏高，右下角的「下一页」被压在面板底下，
 * 而且面板拖不动，于是没法翻页、也就没法累积核对。
 *
 * 这个脚本验证三件事：
 *   1. 面板高度跟着内容走，不再强行占满视口；
 *   2. 标题栏能拖动面板，拖完位置与预期一致；
 *   3. 点「—」能收成一条，此时不再盖住 #next 按钮。
 *
 * 用法：node panel_test.js 9223
 * 前置：本地 8765 有 mock 页；Edge 以 --remote-debugging-port 启动并加载 _dev/devext。
 */

"use strict";

const path = require("path");
const assert = require("assert");
const { CDP } = require("./cdp");

const PORT = process.argv[2] || 9223;
const LEDGER = path.resolve(__dirname, "台账_e2e.xlsx");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((t) => t.type === "page" && t.url.includes("mock-gongdan"));
  if (!target) throw new Error("没找到测试页，确认 Edge 已打开 mock-gongdan.html");

  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  const ctxs = [];
  p.on("Runtime.executionContextCreated", (e) => ctxs.push(e.context));

  await p.send("Runtime.enable");
  await p.send("Page.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2600);

  const ev = async (expr) =>
    (await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const iso = () => ctxs.filter((c) => c.auxData && c.auxData.type === "isolated").pop();
  const evIso = async (expr) => {
    const r = await p.send("Runtime.evaluate", {
      expression: expr, returnByValue: true, contextId: iso().id, awaitPromise: true,
    });
    return r.exceptionDetails ? "ERR " + (r.exceptionDetails.exception || {}).description : r.result.value;
  };

  const sr = (sel) => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(sel)})`;
  const rectOf = (sel) => `(()=>{const n=${sr(sel)}; if(!n) return null; const r=n.getBoundingClientRect();
    return {l:Math.round(r.left),t:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),b:Math.round(r.bottom)};})()`;

  const vh = await ev("window.innerHeight");
  console.log(`视口高度 ${vh}px`);

  // ---------- 1. 刚打开：面板高度应该远小于视口 ----------
  const r0 = await ev(rectOf(".panel"));
  console.log("初始面板:", JSON.stringify(r0));
  assert.ok(r0 && r0.h > 100, "面板应已出现");
  assert.ok(r0.h < vh * 0.9, `面板不该占满一屏（实际 ${r0.h} / 视口 ${vh}）`);

  // ---------- 2. 选台账 + 核对，看内容变多后是否还在屏内 ----------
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
  await sleep(1500);
  console.log("台账:", await ev(`(${sr(".row .v")}||{}).textContent`));

  await clickAt(".primary");
  await sleep(1500);

  const r1 = await ev(rectOf(".panel"));
  const nextRect = await ev(`(()=>{const n=document.getElementById('next'); const r=n.getBoundingClientRect();
    return {l:Math.round(r.left),t:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),b:Math.round(r.bottom)};})()`);
  console.log("核对后面板:", JSON.stringify(r1), "| 下一页按钮:", JSON.stringify(nextRect));

  const overlap = (a, b) =>
    a && b && a.l < b.l + b.w && b.l < a.l + a.w && a.t < b.t + b.h && b.t < a.t + a.h;
  console.log("面板与「下一页」重叠:", overlap(r1, nextRect) ? "是" : "否");
  assert.ok(!overlap(r1, nextRect), "面板不该盖住「下一页」");

  // ---------- 3. 拖动标题栏 ----------
  const hdPt = await ev(`(()=>{const r=${sr(".hd")}.getBoundingClientRect();
    return {x:Math.round(r.left+40), y:Math.round(r.top+r.height/2)};})()`);
  // 小视口时面板会被正确夹在屏幕内；测试按当前可用空间计算拖动距离。
  const DX = -Math.min(420, Math.max(40, hdPt.x - 20));
  const DY = 120;
  for (const type of ["mouseMoved", "mousePressed"]) {
    await p.send("Input.dispatchMouseEvent", { type, x: hdPt.x, y: hdPt.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
  }
  for (let i = 1; i <= 6; i++) {
    await p.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: hdPt.x + (DX * i) / 6, y: hdPt.y + (DY * i) / 6, button: "left",
    });
    await sleep(40);
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hdPt.x + DX, y: hdPt.y + DY, button: "left", clickCount: 1 });
  await sleep(300);

  const r2 = await ev(rectOf(".panel"));
  console.log("拖动后面板:", JSON.stringify(r2));
  assert.ok(Math.abs(r2.l - (r1.l + DX)) < 40, `拖动没生效：${r1.l} → ${r2.l}（期望约 ${r1.l + DX}）`);

  // ---------- 4. 收起 ----------
  await clickAt(".btn.min");
  await sleep(350);
  const r3 = await ev(rectOf(".panel"));
  console.log("收起后面板:", JSON.stringify(r3));
  assert.ok(r3.h <= 60, `收起后应只剩标题栏，实际高 ${r3.h}px`);
  const nextVisible = await ev(`(()=>{const n=document.getElementById('next'); const r=n.getBoundingClientRect();
    const el=document.elementFromPoint(Math.round(r.left+r.width/2), Math.round(r.top+r.height/2));
    return el ? el.id || el.tagName : 'null';})()`);
  console.log("「下一页」按钮中心点命中:", nextVisible);
  assert.strictEqual(nextVisible, "next", "收起后应能点到「下一页」");

  // ---------- 5. 位置记忆（重新打开时读取） ----------
  const saved = await evIso(`chrome.storage.local.get(["panel_pos"]).then(g=>JSON.stringify(g))`);
  console.log("已保存位置:", saved);

  // 截图留档
  const shot = await p.send("Page.captureScreenshot", { format: "png" });
  require("fs").writeFileSync(
    path.resolve(__dirname, "../../../生成产物/截图/_ext_panel_01_收起不挡按钮.png"),
    Buffer.from(shot.data, "base64")
  );

  // 展开再截一张
  await clickAt(".btn.min");
  await sleep(350);
  const shot2 = await p.send("Page.captureScreenshot", { format: "png" });
  require("fs").writeFileSync(
    path.resolve(__dirname, "../../../生成产物/截图/_ext_panel_02_拖动后展开.png"),
    Buffer.from(shot2.data, "base64")
  );

  console.log("✓ 面板拖动/收起/不挡按钮 全部通过");
  p.close();
})().catch((e) => {
  console.error("FAIL:", e.message);
  process.exit(1);
});

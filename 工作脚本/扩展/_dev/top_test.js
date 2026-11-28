/**
 * top_test.js —— 面板被网页遮挡的回归测试
 *
 * 用户报的现象：面板拖到左侧后，网页的固定侧边栏/ sticky 表头压到面板上面，
 * 两套文字叠在一起看不清。
 *
 * 根因：面板只靠 z-index: 2147483600 压，但后台系统常用更高（甚至 2147483647）
 * 的固定定位元素，且它们是后渲染的，永远在上面。
 *
 * 修法：把面板放进 popover 容器，进浏览器 top layer，跟页面不在同一层叠体系。
 *
 * 这个脚本验证：
 *   1. pop 容器确实处于 :popover-open（真进了顶层）；
 *   2. 页面上有个 z-index: 2147483647 的全屏遮挡层时，面板中心点依然命中的是面板；
 *   3. 面板照常显示、照常能拖动（没因为改层级搞坏别的）。
 *
 * 用法：node top_test.js 9223
 */

"use strict";

const assert = require("assert");
const { CDP } = require("./cdp");

const PORT = process.argv[2] || 9223;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((t) => t.type === "page" && t.url.includes("mock-gongdan"));
  if (!target) throw new Error("没找到测试页，确认 Edge 已打开 mock-gongdan.html");

  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2800);

  const ev = async (expr) =>
    (await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

  const sr = (sel) => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(sel)})`;

  // 扩展装上了吗
  const mounted = await ev(`!!document.querySelector('.host')`);
  assert.ok(mounted, "扩展没注入（.host 不存在）");

  // ---------- 1. pop 是否真的进了 top layer ----------
  const openState = await ev(`${sr(".pop")}.matches(":popover-open")`);
  console.log("pop 处于 :popover-open:", openState);
  assert.strictEqual(openState, true, "pop 没进 top layer，说明回退成了普通容器");

  // ---------- 2. 造一个比我们 z-index 更高的遮挡层 ----------
  await ev(`(()=>{
    const d = document.createElement('div');
    d.id = '__blocker';
    d.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(255,0,0,.001)';
    document.documentElement.appendChild(d);
    return 1;
  })()`);
  await sleep(120);

  const hit = await ev(`(()=>{
    const panel = ${sr(".panel")};
    const r = panel.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + 46);   // 标题栏偏上一点，避开内容区滚动条
    const got = document.elementFromPoint(x, y);
    return got ? (got.className || got.id || got.tagName) : 'null';
  })()`);
  console.log("面板区域命中元素:", hit);
  assert.ok(hit !== "__blocker", "面板被 z-index 更高的网页元素盖住了");

  // 换个更狠的：sticky 表头那种局部遮挡，压在面板中部
  const hitMid = await ev(`(()=>{
    const panel = ${sr(".panel")};
    const r = panel.getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    const got = document.elementFromPoint(x, y);
    return got ? (got.className || got.id || got.tagName) : 'null';
  })()`);
  console.log("面板中心命中元素:", hitMid);
  assert.ok(hitMid !== "__blocker", "面板中部被盖住");

  // ---------- 3. 面板还在、尺寸正常、能拖 ----------
  const r0 = await ev(`(()=>{const r=${sr(".panel")}.getBoundingClientRect();
    return {l:Math.round(r.left),t:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)};})()`);
  console.log("面板位置尺寸:", JSON.stringify(r0));
  assert.ok(r0.w > 300 && r0.h > 100, `面板尺寸异常：${JSON.stringify(r0)}`);

  const hdPt = await ev(`(()=>{const r=${sr(".hd")}.getBoundingClientRect();
    return {x:Math.round(r.left+40), y:Math.round(r.top+r.height/2)};})()`);
  const DX = -160;
  for (const type of ["mouseMoved", "mousePressed"]) {
    await p.send("Input.dispatchMouseEvent", { type, x: hdPt.x, y: hdPt.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
  }
  for (let i = 1; i <= 5; i++) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hdPt.x + (DX * i) / 5, y: hdPt.y, button: "left" });
    await sleep(40);
  }
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: hdPt.x + DX, y: hdPt.y, button: "left", clickCount: 1 });
  await sleep(300);

  const r1 = await ev(`(()=>{const r=${sr(".panel")}.getBoundingClientRect();
    return {l:Math.round(r.left),t:Math.round(r.top)};})()`);
  console.log("拖动后:", JSON.stringify(r1));
  assert.ok(Math.abs(r1.l - (r0.l + DX)) < 40, `拖动失效：${r0.l} → ${r1.l}`);

  // 拖到左侧后，面板仍应压在那个遮挡层之上
  const hitAfterDrag = await ev(`(()=>{
    const panel = ${sr(".panel")};
    const r = panel.getBoundingClientRect();
    const got = document.elementFromPoint(Math.round(r.left + r.width/2), Math.round(r.top + r.height/2));
    return got ? (got.className || got.id || got.tagName) : 'null';
  })()`);
  console.log("拖到左侧后命中:", hitAfterDrag);
  assert.ok(hitAfterDrag !== "__blocker", "拖到左侧后被盖住");

  // 收尾
  await ev(`(()=>{const d=document.getElementById('__blocker'); if(d) d.remove(); return 1;})()`);
  p.close && p.close();
  console.log("\n全部通过：面板确实在网页之上，拖动正常。");
})().catch((e) => {
  console.error("失败:", e.message);
  process.exit(1);
});

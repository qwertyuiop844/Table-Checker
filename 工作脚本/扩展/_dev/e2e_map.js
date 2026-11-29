/**
 * e2e_map.js —— 在真实 Edge 里验证「手动调列」
 *
 * 为什么要测这个：自动配对是猜的。用户在真实系统上撞到"它把 A 配到 B 上"时，
 * 如果只能来报 bug、等我改代码发版，这个工具就没法给别人用。
 * 所以必须有一条"人说了算"的路，而且这条路上的每一步都要真的能用：
 *   点「调整」→ 展开 → 改一个下拉 → 立刻重算 → 恢复自动能回去
 *
 * 用法：node e2e_map.js 9243
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = Number(process.argv[2] || 9243);
// 故意用另一个文件名：Edge 会记住上次选的台账，名字相同的话"已载入"
// 这句会立刻成立，测试就会在文件真正读完之前往下走（踩过一次）
const LEDGER = path.resolve(__dirname, "台账_库存_调列.xlsx");
const PAGE = "http://127.0.0.1:8765/mock-inventory.html";
const SHOT = path.resolve(__dirname, "..", "..", "..", "生成产物", "截图", "_ext_manual_map.png");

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

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((x) => x.type === "page");
  if (!target) throw new Error("没有找到页面目标");

  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });

  const ev = async (expr) =>
    (await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

  const root = `document.querySelector('.host') && document.querySelector('.host').shadowRoot`;
  const sr = (sel) => `(${root}).querySelector(${JSON.stringify(sel)})`;

  await p.send("Page.navigate", { url: PAGE });
  await sleep(2600);

  if (!(await ev(`Boolean(${root})`))) throw new Error("面板没有注入");
  console.log("[1] 面板已注入");

  // ---- 选台账 ----
  const pt = await ev(`(() => {
    const r = ${sr(".mini-btn")}.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  const chooser = p.waitFor("Page.fileChooserOpened", 6000);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await p.send("Input.dispatchMouseEvent", {
      type, x: pt.x, y: pt.y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: 1,
    });
  }
  const opened = await chooser;
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: opened.backendNodeId });

  for (let i = 0; i < 60; i++) {
    if ((await ev(`(${sr(".row .v")} || {}).textContent || ""`)).includes("台账_库存_调列")) break;
    await sleep(150);
  }

  const cmpOf = `(() => {
    const rows = (${root}).querySelectorAll(".row");
    const v = rows[2] && rows[2].querySelector(".v");
    return v ? { text: v.textContent, title: v.title } : null;
  })()`;

  const before = await ev(cmpOf);
  console.log("[2] 自动配对：", before && before.text);
  ok(before && before.text.indexOf("比 ") === 0, "比对行给出了自动结果", before && before.text);
  ok(before && before.text.indexOf("手动") < 0, "自动结果不带「手动」标记");

  // ---- 先核对一次，拿到基准结论（后面要比"改列后有没有跟着变"）----
  await ev(`${sr(".primary")}.click()`);
  await sleep(1600);
  const sumBefore = await ev(`((${sr(".ft .sum")} || {}).textContent || "")`);
  const chipsBefore = await ev(
    `Array.from((${root}).querySelectorAll(".chip")).map((n) => n.textContent).join(" | ")`
  );
  console.log("[2.5] 基准结论：", sumBefore, "|", chipsBefore || "(无差异)");
  ok(sumBefore.length > 0, "核对跑出了结论", sumBefore);

  // ---- 真的点一下「调整」（走命中检测，不是 JS click）----
  const btnPt = await ev(`(() => {
    const rows = (${root}).querySelectorAll(".row");
    const b = rows[2].querySelector(".mini-btn");
    const r = b.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await p.send("Input.dispatchMouseEvent", {
      type, x: btnPt.x, y: btnPt.y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: 1,
    });
  }
  await sleep(400);

  const box = await ev(`(() => {
    const b = ${sr(".pairbox")};
    return { open: b.classList.contains("open"), rows: b.querySelectorAll(".pr").length };
  })()`);
  console.log("[3] 调列区：", JSON.stringify(box));
  ok(box.open, "点「调整」后列区展开");
  ok(box.rows > 0, "列出了当前的配对", box.rows);

  // 展开后必须还压得住页面。注意：面板在 Shadow DOM + top layer 里，
  // 从页面这一侧 elementFromPoint 只会拿到宿主元素 .host —— 那正是"没人压住我们"的证据
  const hit = await ev(`(() => {
    const b = ${sr(".pairbox")};
    const r = b.getBoundingClientRect();
    const el = document.elementFromPoint(Math.round(r.x + r.width / 2), Math.round(r.y + 10));
    return el ? String(el.className || el.tagName) : null;
  })()`);
  ok(hit === "host" || hit === "pairbox", "列区在页面最上层（命中的是我们自己，不是网页元素）", hit);

  const rowsInfo = await ev(`(() => {
    const b = ${sr(".pairbox")};
    return Array.from(b.querySelectorAll(".pr")).map((r) => {
      const s = r.querySelectorAll("select");
      return {
        sys: s[0].options[s[0].selectedIndex].textContent,
        led: s[1].options[s[1].selectedIndex].textContent,
        sysOpts: s[0].options.length,
        ledOpts: s[1].options.length,
      };
    });
  })()`);
  console.log("       当前配对：", rowsInfo.map((r) => `${r.sys}↔${r.led}`).join("，"));
  ok(rowsInfo.every((r) => r.sysOpts >= 3 && r.ledOpts >= 3), "两个下拉都能换列（选项齐全）");

  // ---- 改一列：把「库存数量」那一行的台账列换成「保管人」 ----
  const changed = await ev(`(() => {
    const b = ${sr(".pairbox")};
    const rows = Array.from(b.querySelectorAll(".pr"));
    const row = rows.find((r) => {
      const s = r.querySelectorAll("select")[0];
      return s && s.options[s.selectedIndex].textContent.indexOf("库存数量") >= 0;
    }) || rows[0];
    const s = row.querySelectorAll("select")[1];
    const oldText = s.options[s.selectedIndex].textContent;
    let idx = 1;
    for (let i = 1; i < s.options.length; i++) {
      if (s.options[i].textContent === "保管人") { idx = i; break; }
    }
    if (idx === s.selectedIndex) return { sys: "", oldText, newText: null };
    const sysText = row.querySelectorAll("select")[0].options[row.querySelectorAll("select")[0].selectedIndex].textContent;
    s.value = s.options[idx].value;
    s.dispatchEvent(new Event("change", { bubbles: true }));
    return { sys: sysText, oldText, newText: s.options[idx].textContent };
  })()`);
  await sleep(600);
  console.log("       改动：", changed.oldText, "→", changed.newText);

  const after = await ev(cmpOf);
  console.log("[4] 改一列后：", after && after.text);
  console.log("       详情：", after && after.title.replace(/\n/g, "  |  "));
  ok(after && after.text.indexOf("手动") >= 0, "比对行标出了「手动」", after && after.text);
  ok(after && after.title.indexOf("手动指定") >= 0, "悬停详情里写明是哪几列手动指定的");
  ok(
    after && changed.newText && after.title.indexOf(`${changed.sys} ↔ ${changed.newText}`) >= 0,
    `新配的「${changed.sys} ↔ ${changed.newText}」出现在结果里`,
    after && after.title
  );
  // 改动只影响动过的那一行，没动的不能被一并标成手动
  const manualLines = (after && after.title ? after.title.split("\n") : []).filter((l) => l.indexOf("手动指定") >= 0);
  ok(manualLines.length === 1, "只有改过的那一列变成「手动指定」", manualLines);

  // 改了以后结果必须跟着重算，不是只改一行字
  const sumChanged = await ev(`((${sr(".ft .sum")} || {}).textContent || "")`);
  const chipsChanged = await ev(
    `Array.from((${root}).querySelectorAll(".chip")).map((n) => n.textContent).join(" | ")`
  );
  console.log("       改列后结论：", sumChanged, "|", chipsChanged || "(无差异)");
  ok(
    sumChanged !== sumBefore || chipsChanged !== chipsBefore,
    "改列后结论跟着重算（不是只改显示）",
    { before: sumBefore, after: sumChanged }
  );

  // ---- 恢复自动 ----
  await ev(`(() => {
    const b = ${sr(".pairbox")};
    const btn = Array.from(b.querySelectorAll("button")).find((x) => x.textContent.indexOf("恢复自动") >= 0);
    if (btn) btn.click();
  })()`);
  await sleep(600);
  const back = await ev(cmpOf);
  console.log("[5] 恢复自动后：", back && back.text);
  ok(back && back.text === (before && before.text), "和最初一模一样", { before: before && before.text, back: back && back.text });
  const sumBack = await ev(`((${sr(".ft .sum")} || {}).textContent || "")`);
  ok(sumBack === sumBefore, "结论也回到基准", { before: sumBefore, back: sumBack });

  // ---- 收起 ----
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await p.send("Input.dispatchMouseEvent", {
      type, x: btnPt.x, y: btnPt.y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: 1,
    });
  }
  await sleep(300);
  ok(!(await ev(`(${sr(".pairbox")}).classList.contains("open")`)), "再点一次收起");

  // 截图留档：重新展开再拍
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
    await p.send("Input.dispatchMouseEvent", {
      type, x: btnPt.x, y: btnPt.y,
      button: type === "mouseMoved" ? "none" : "left",
      clickCount: 1,
    });
  }
  await sleep(400);
  const shot = await p.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(path.dirname(SHOT), { recursive: true });
  fs.writeFileSync(SHOT, Buffer.from(shot.data, "base64"));
  console.log("       截图：", SHOT);

  p.close();
  console.log(`\n${fail ? "✗" : "✓"} 手动调列 ${pass} 项${fail ? `，失败 ${fail} 项` : ""}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("FAIL:", e && e.stack ? e.stack : e);
  process.exit(1);
});

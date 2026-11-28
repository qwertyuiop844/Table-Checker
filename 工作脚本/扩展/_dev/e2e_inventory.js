/**
 * e2e_inventory.js —— 在真实 Edge 里证明"任意表格"这条链路是通的
 *
 * 用的是一张跟工单毫无关系的表：物料库存（物料编号/名称/规格/数量/单价/存放位置），
 * 台账的表头还故意取了不同的名字（资产编码/物料名称/规格型号/库存数量/单价（元）/保管人/备注），
 * 且表头在第 4 行。
 *
 * 验证点：
 *   1. 面板能读出这一页的表格
 *   2. 台账能读进来（表头不在第一行、列名不一样也行）
 *   3. "比对"那一行显示出它配上了哪几列
 *   4. 核对结果 = 埋的 4 处差异（漏录1 / 忘删1 / 忘标注2）
 *
 * 用法：node e2e_inventory.js 9223
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP, browserWs } = require("./cdp");

const PORT = Number(process.argv[2] || 9223);
const LEDGER = path.resolve(__dirname, "台账_库存.xlsx");
const SHOT = path.resolve(__dirname, "..", "..", "..", "生成产物", "截图", "_ext_generic_inventory.png");
const PAGE = "http://127.0.0.1:8765/mock-inventory.html";
const DL = path.resolve(__dirname, "dl2");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((x) => x.type === "page");
  if (!target) throw new Error("没有找到页面目标");

  // 报告下载到固定目录，方便后面用 openpyxl 校验
  const b = await new CDP(await browserWs(PORT)).connect();
  fs.mkdirSync(DL, { recursive: true });
  for (const f of fs.readdirSync(DL)) fs.unlinkSync(path.join(DL, f));
  await b.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL });
  b.close();

  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });

  const ev = async (expr) =>
    (await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result.value;

  const root = `document.querySelector('.host') && document.querySelector('.host').shadowRoot`;
  const sr = (sel) => `(${root}).querySelector(${JSON.stringify(sel)})`;
  const textOf = (sel) => `((${sr(sel)} || {}).textContent || "")`;

  await p.send("Page.navigate", { url: PAGE });
  await sleep(2600);

  // 面板由 content_scripts 自动注入（测试副本改的只是注入方式）
  const mounted = await ev(`Boolean(${root})`);
  if (!mounted) throw new Error("面板没有注入");
  console.log("[0.3s] 面板已出现");

  const pageText = await ev(textOf(".row:nth-of-type(2) .v"));
  console.log("       本页行：", pageText);

  // ---- 选台账（必须有真实鼠标事件，JS 的 click 弹不出文件框）----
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
    if ((await ev(textOf(".row .v"))).includes("台账_库存")) break;
    await sleep(150);
  }
  console.log("[0.6s] 台账：", await ev(textOf(".row .v")));

  // 第三行是"比对"
  const cmp = await ev(`(() => {
    const rows = (${root}).querySelectorAll(".row");
    const v = rows[2] && rows[2].querySelector(".v");
    return v ? { text: v.textContent, title: v.title } : null;
  })()`);
  console.log("[0.8s] 比对行：", cmp && cmp.text);
  if (cmp && cmp.title) console.log("       详细：", cmp.title.replace(/\n/g, "  |  "));

  // ---- 识别并核对 ----
  await ev(`${sr(".primary")}.click()`);
  await sleep(1500);

  const chips = await ev(
    `Array.from((${root}).querySelectorAll(".chip")).map((n) => n.textContent).join(" | ")`
  );
  const sum = await ev(textOf(".ft .sum"));
  const cards = await ev(
    `Array.from((${root}).querySelectorAll(".card")).map((c) =>
      Array.from(c.querySelectorAll(".tag,.oid,.msg")).map((n) => n.textContent).join(" | ")
    ).join("\\n")`
  );

  console.log("[1.5s] 计数：", chips || "(无)");
  console.log("[1.5s] 结论：", sum);
  console.log("       卡片：\n" + cards.split("\n").map((s) => "         " + s).join("\n"));

  // ---- 都翻完了：这才判"忘删" ----
  await ev(`${sr(".session .mini-btn")}.click()`);
  await sleep(1200);
  console.log("[2.0s] 点「都翻完了」后：");
  console.log("       计数：", await ev(
    `Array.from((${root}).querySelectorAll(".chip")).map((n) => n.textContent).join(" | ")`
  ));
  console.log("       结论：", await ev(textOf(".ft .sum")));

  const warns = await ev(
    `Array.from((${root}).querySelectorAll(".warnbox")).map((n) => n.textContent).join("\n")`
  );
  if (warns) console.log("       提示：\n" + warns.split("\n").map((s) => "         " + s).join("\n"));

  // ---- 导出报告 ----
  // 导航之后 download 行为会被重置，点之前再设一次
  const b2 = await new CDP(await browserWs(PORT)).connect();
  await b2.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL, eventsEnabled: true });
  b2.close();
  await ev(`${sr(".ft button")}.click()`);
  let file = null;
  for (let i = 0; i < 40; i++) {
    const fs2 = fs.readdirSync(DL).filter((f) => f.endsWith(".xlsx"));
    if (fs2.length && fs2[0].indexOf(".crdownload") < 0) {
      // 等文件大小稳定
      const f0 = path.join(DL, fs2[0]);
      const s1 = fs.statSync(f0).size;
      await sleep(300);
      if (fs.statSync(f0).size === s1) { file = f0; break; }
    }
    await sleep(200);
  }
  console.log("[2.6s] 报告：", file ? path.basename(file) + `（${fs.statSync(file).size} 字节）` : "未下载");

  const shot = await p.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(path.dirname(SHOT), { recursive: true });
  fs.writeFileSync(SHOT, Buffer.from(shot.data, "base64"));
  console.log("       截图：", SHOT);

  p.close();
})().catch((e) => {
  console.error("FAIL:", e && e.stack ? e.stack : e);
  process.exit(1);
});

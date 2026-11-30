/**
 * e2e.js —— 在真实 Edge（headless）里跑完整流程
 *
 *   选台账 Excel → 识别并核对 → 翻到第 2 页（自动累积）→ 都翻完了 → 导出报告
 *
 * 用的都是正式代码：扩展容器、Shadow DOM、我们自己的 xlsx 解析和报告生成。
 * 唯一被替换的是「点工具栏图标」这一步（见 mkdevext.py），因为自动化点不了浏览器工具栏。
 *
 * 用法：node e2e.js [调试端口]
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP, browserWs } = require("./cdp");

const PORT = Number(process.argv[2] || 9223);
const OUT = path.resolve(__dirname, "../../../生成产物/截图");
const DL = path.resolve(__dirname, "dl");
const LEDGER = path.resolve(__dirname, "台账_e2e.xlsx");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const t0 = Date.now();
  const log = (msg) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${msg}`);

  // 浏览器级连接：设下载目录
  const b = await new CDP(await browserWs(PORT)).connect();
  fs.mkdirSync(DL, { recursive: true });
  for (const f of fs.readdirSync(DL)) fs.unlinkSync(path.join(DL, f));
  await b.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: DL });

  // 页面级连接
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const pageTarget = list.find((t) => t.type === "page" && t.url.includes("mock-gongdan"));
  if (!pageTarget) throw new Error("没找到测试页，targets=" + list.map((t) => t.type + ":" + t.url).join(", "));
  log("已连上测试页：" + pageTarget.url);

  const p = await new CDP(pageTarget.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });

  const evalJS = async (expr) => {
    const r = await p.send("Runtime.evaluate", {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error("页面报错：" + JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };

  const ui = (sel) => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(sel)})`;
  // 注意外层括号：不加的话 `a || ''.includes(x)` 会被当成 `a || (...)`，恒为真
  const text = (sel) => `((${ui(sel)}||{}).textContent||'')`;

  // 真点（走 CDP 输入事件，浏览器认为这是用户的手）——选文件必须有用户手势，
  // 用 JS 的 element.click() 会被浏览器静默拦掉，弹不出选择框。
  const realClick = async (sel) => {
    const pt = await evalJS(`(()=>{const r=${ui(sel)}.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "none" });
    await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  };

  const waitFor = async (expr, timeoutMs = 8000, label = expr) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (await evalJS(expr)) return true;
      await sleep(120);
    }
    throw new Error("等待超时：" + label);
  };

  // S4 起核对前必须先确认采集结果，"识别并核对"一条龙没有了；
  // 这个脚本原来的断言都还能用，只是中间多了开预览、点确认这一步。
  const previewOpen = `!!(document.querySelector('.pv-host') && document.querySelector('.pv-host').shadowRoot.querySelector('.box.open'))`;
  const confirmPreview = async () => {
    await waitFor(previewOpen, 8000, "预览打开");
    await sleep(250);
    await evalJS(`document.querySelector('.pv-host').shadowRoot.querySelector('.ft .go').click()`);
    await waitFor(`!${previewOpen}`, 8000, "预览关闭");
    await sleep(900);
  };

  // ---------- 1. 面板自动出现 ----------
  await waitFor(`!!document.querySelector('.host') && !!document.querySelector('.host').shadowRoot.querySelector('.panel.open')`, 8000, "面板出现");
  log("面板已出现；" + (await evalJS(text(".row:nth-child(2) .v"))));

  // ---------- 2. 选台账 ----------
  const chooser = p.waitFor("Page.fileChooserOpened", 8000);
  await realClick(".mini-btn");
  const opened = await chooser.catch(() => null);
  if (!opened) throw new Error("没有拦截到文件选择框");
  log("文件选择框已拦截，注入台账：" + path.basename(LEDGER));
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: opened.backendNodeId });

  await waitFor(`${text(".row .v")}.includes('台账_e2e')`, 8000, "台账读入");
  log("台账已读入：" + (await evalJS(text(".row .v"))));

  // ---------- 3. 第 1 页识别 + 核对 ----------
  await evalJS(`${ui(".primary")}.click()`);
  await confirmPreview();
  await waitFor(`!${ui(".primary")}.disabled`, 10000, "核对完成");
  await sleep(300);

  const snapshot = async () => ({
    page: await evalJS(text(".row:nth-child(2) .v")),
    chips: await evalJS(
      `Array.from(document.querySelector('.host').shadowRoot.querySelectorAll('.chip')).map(n=>n.textContent).join(' | ')`
    ),
    sum: await evalJS(text(".ft .sum")),
    cards: await evalJS(`document.querySelector('.host').shadowRoot.querySelectorAll('.card').length`),
  });

  const p1 = await snapshot();
  log(`第 1 页：${p1.page}`);
  log(`  计数：${p1.chips || "（无）"}`);
  log(`  结论：${p1.sum}（卡片 ${p1.cards} 张）`);
  await p.send("Page.captureScreenshot", { format: "png" }).then((r) =>
    fs.writeFileSync(path.join(OUT, "_ext_e2e_1_第一页.png"), Buffer.from(r.data, "base64"))
  );

  // ---------- 4. 翻到第 2 页，靠 MutationObserver 自动累积 ----------
  await evalJS(`document.getElementById('next').click()`);
  await waitFor(`${text(".row:nth-child(2) .v")}.includes('第2/2页') || ${text(".row:nth-child(2) .v")}.includes('新增')`, 8000, "第 2 页识别");
  await sleep(1200);
  // 采集到新内容后上一次确认失效，再走一遍预览才会出第 2 页的结论
  await evalJS(`${ui(".primary")}.click()`);
  await confirmPreview();
  const p2 = await snapshot();
  log(`第 2 页：${p2.page}`);
  log(`  计数：${p2.chips || "（无）"}  ← 此时还没判「忘删」`);
  log(`  结论：${p2.sum}`);

  // ---------- 5. 都翻完了 ----------
  await evalJS(`document.querySelector('.host').shadowRoot.querySelector('.session .mini-btn').click()`);
  await confirmPreview();
  const p3 = await snapshot();
  log(`翻完：${p3.chips || "（无）"}`);
  log(`  结论：${p3.sum}`);
  await p.send("Page.captureScreenshot", { format: "png" }).then((r) =>
    fs.writeFileSync(path.join(OUT, "_ext_e2e_2_翻完结论.png"), Buffer.from(r.data, "base64"))
  );

  // ---------- 6. 导出报告 ----------
  const before = new Set(fs.readdirSync(DL));
  await evalJS(`Array.from(document.querySelector('.host').shadowRoot.querySelectorAll('.ft button')).pop().click()`);
  let got = null;
  for (let i = 0; i < 60; i++) {
    await sleep(200);
    const now = fs.readdirSync(DL).filter((f) => !before.has(f) && !f.endsWith(".crdownload"));
    if (now.length) {
      got = path.join(DL, now[0]);
      break;
    }
  }
  if (!got) throw new Error("没等到导出的文件");
  const size = fs.statSync(got).size;
  log(`报告已下载：${path.basename(got)}（${(size / 1024).toFixed(1)} KB）`);

  // ---------- 汇总 ----------
  const summary = { page1: p1, page2: p2, final: p3, report: got, reportSize: size };
  fs.writeFileSync(path.join(__dirname, "e2e_result.json"), JSON.stringify(summary, null, 2), "utf8");
  console.log("\nE2E_OK " + JSON.stringify({ p1: p1.chips, p2: p2.chips, p3: p3.chips, size }));

  p.close();
  b.close();
}

main().catch((e) => {
  console.error("E2E_FAIL " + e.message);
  process.exit(1);
});

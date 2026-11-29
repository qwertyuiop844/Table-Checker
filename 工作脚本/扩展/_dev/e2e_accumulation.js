/**
 * e2e_accumulation.js —— 真实 Edge 中验证翻页累积与左右滑动拼列
 *
 * 全部通过真实界面完成，不直接读内部状态：
 *   - 同页重复编号把 3 条都累计出来，而不是被去重成 2 条；
 *   - 点“下一页”后累计到 5 条；
 *   - 左右滑动露出另一组列后，比对行自动补上「单价」；
 *   - 再滑回来，已经补到的列和记录都不丢；
 *   - 点“清空”只清本轮记录，台账仍在。
 *
 * 用法：node e2e_accumulation.js 9243
 */

"use strict";

const path = require("path");
const { CDP } = require("./cdp");

const PORT = Number(process.argv[2] || 9243);
const PAGE = "http://127.0.0.1:8765/mock-vertical-horizontal.html";
const LEDGER = path.resolve(__dirname, "台账_翻页滑动.xlsx");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
const ok = (msg, cond, extra) => {
  if (cond) { pass++; console.log("  ✓", msg); }
  else { console.log("  ✗", msg, extra === undefined ? "" : "→ " + extra); process.exitCode = 1; }
};

(async () => {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const target = list.find((x) => x.type === "page");
  if (!target) throw new Error("没有找到页面目标");
  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await p.send("Page.navigate", { url: PAGE });
  await sleep(2500);

  const ev = async (expr) => {
    const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails.exception));
    return r.result.value;
  };
  const root = `document.querySelector('.host') && document.querySelector('.host').shadowRoot`;
  const rowText = (key) => `(() => {
    const r = Array.from(${root}.querySelectorAll('.row')).find(x => (x.querySelector('.k')||{}).textContent === ${JSON.stringify(key)});
    return r ? (r.querySelector('.v')||{}).textContent || '' : '';
  })()`;
  const waitFor = async (expr, timeout = 10000, label = expr) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (await ev(expr)) return;
      await sleep(120);
    }
    throw new Error("等待超时：" + label);
  };
  const clickText = async (selector, labels) => {
    const wanted = Array.isArray(labels) ? labels : [labels];
    const pt = await ev(`(() => {
      const wanted = ${JSON.stringify(wanted)};
      const b = Array.from(${root}.querySelectorAll(${JSON.stringify(selector)})).find(x => wanted.includes(x.textContent.trim()));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
    })()`);
    if (!pt) throw new Error("找不到按钮：" + wanted.join(" / "));
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await p.send("Input.dispatchMouseEvent", {
        type, x: pt.x, y: pt.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1,
      });
    }
  };

  await waitFor(`Boolean(${root}) && Boolean(${root}.querySelector('.panel.open'))`, 8000, "面板注入");
  console.log("[1] 面板已注入");

  // 通过真实文件选择框载入台账
  const chooser = p.waitFor("Page.fileChooserOpened", 8000);
  await clickText(".mini-btn", ["选择台账", "换一个"]);
  const opened = await chooser.catch(() => null);
  if (!opened) throw new Error("没有拦截到文件选择框");
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: opened.backendNodeId });
  await waitFor(`${rowText("台账")}.includes('台账_翻页滑动')`, 8000, "台账读入");
  console.log("[2] 台账已读入");

  // 第 1 页：3 条，其中 A001 有两条
  await ev(`${root}.querySelector('.primary').click()`);
  await waitFor(`${root}.querySelector('.session.show') && ${root}.querySelector('.session .txt').textContent.includes('已累计 3 条')`, 10000, "第一页累计 3 条");
  ok("同一页两个 A001 都保留，第一页累计 3 条", true);
  ok("初始比对列是 编号/名称/数量", (await ev(rowText("比对"))).includes("数量"),
    await ev(rowText("比对")));

  // 左右滑动：当前页只露出「单价」列，自动重扫后应把新列补进布局
  await ev(`document.getElementById('toggle').click()`);
  await waitFor(`${rowText("比对")}.includes('单价')`, 10000, "左右滑动后自动补单价列");
  ok("左右滑动后自动重扫并补上「单价」", (await ev(rowText("比对"))).includes("单价"),
    await ev(rowText("比对")));
  ok("横向补列没有把 3 条记录冲掉", (await ev(`${root}.querySelector('.session .txt').textContent`)).includes("已累计 3 条"),
    await ev(`${root}.querySelector('.session .txt').textContent`));

  // 下一页：再累计 2 条
  await ev(`document.getElementById('next').click()`);
  await waitFor(`${root}.querySelector('.session .txt').textContent.includes('已累计 5 条')`, 10000, "第二页累计 5 条");
  ok("翻到第二页后累计 5 条", true);
  ok("分页信息仍在", (await ev(rowText("本页"))).includes("第2/2页"), await ev(rowText("本页")));

  // 再滑回窄视图：已有列和记录都不能丢
  await ev(`document.getElementById('toggle').click()`);
  await waitFor(`${root}.querySelector('.session .txt').textContent.includes('已累计 5 条')`, 8000, "滑回窄视图");
  await sleep(900);
  ok("滑回窄视图后仍然 5 条", (await ev(`${root}.querySelector('.session .txt').textContent`)).includes("已累计 5 条"));
  ok("已经补到的「单价」列没有丢", (await ev(rowText("比对"))).includes("单价"),
    await ev(rowText("比对")));

  // 修改当前页第一条的数量，再点重新识别；应更新而不是新增
  await ev(`document.querySelector('#body tr td:nth-child(3)').textContent = '41'`);
  await ev(`${root}.querySelector('.primary').click()`);
  await sleep(1500);
  ok("修改同一记录的值后仍是 5 条，没有重复新增",
    (await ev(`${root}.querySelector('.session .txt').textContent`)).includes("已累计 5 条"),
    await ev(`${root}.querySelector('.session .txt').textContent`));

  // 清空本轮，台账保留
  await clickText(".mini-btn", "清空");
  await waitFor(`${rowText("本页")}.includes('尚未识别')`, 6000, "清空本轮");
  ok("清空后本页回到尚未识别", (await ev(rowText("本页"))).includes("尚未识别"), await ev(rowText("本页")));
  ok("清空后台账仍在", (await ev(rowText("台账"))).includes("台账_翻页滑动"), await ev(rowText("台账")));

  p.close();
  console.log(`\n${process.exitCode ? "✗ 有用例失败" : "✓"} 翻页/左右滑动累积 ${pass} 项全部通过`);
})().catch((e) => {
  console.error("E2E_FAIL", e && e.stack ? e.stack : e);
  process.exit(1);
});

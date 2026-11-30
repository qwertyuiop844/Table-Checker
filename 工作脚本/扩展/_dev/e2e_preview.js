/**
 * e2e_preview.js —— 采集预览（S4）在真实浏览器里的验证
 *
 * 覆盖用户要求的四类页面：普通表格、卡片式、多页、动态加载。
 * 每个场景都走真实 DOM 点击（不是直接调函数），因为要验的正是
 * "用户点了这个按钮，界面上会发生什么"。
 *
 * 用法：node e2e_preview.js [调试端口]
 * 前置：python -m http.server 8765（在 _dev 目录）+ Edge --headless=new --remote-debugging-port=9251
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = Number(process.argv[2] || 9251);
const BASE = "http://127.0.0.1:8765";
const EXT = path.resolve(__dirname, "..");
// 台账要和 mock-gongdan 的列真的对得上：S5 之后如果列对不上（以前那本
// 「编号/名称/数量/单价」的通用台账），引擎会拒绝出结论——这是对的，
// 但这份测试要验的是预览流程，所以用结构一致的 11 月台账。
const LEDGER = path.resolve(__dirname, "台账_e2e.xlsx");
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

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  if (!m) throw new Error("background.js 里没找到 FILES");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

const CHROME_STUB = `
  window.chrome = window.chrome || {};
  window.chrome.storage = window.chrome.storage || { local: {} };
  window.chrome.storage.local.get = function () { return Promise.resolve({}); };
  window.chrome.storage.local.set = function () { return Promise.resolve(); };
`;

async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  });
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text + " " + JSON.stringify(r.exceptionDetails.exception));
  }
  return r.result.value;
}

async function openPage(url) {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, {
    method: "PUT",
  });
  const target = await res.json();
  const p = await new CDP(target.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  for (let i = 0; i < 40; i++) {
    if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
    await sleep(150);
  }
  return p;
}

async function injectAll(p) {
  await p.send("Runtime.evaluate", { expression: CHROME_STUB, sourceURL: "chrome-stub.js" });
  for (const rel of sourceFiles()) {
    const code = fs.readFileSync(path.join(EXT, rel), "utf8");
    const r = await p.send("Runtime.evaluate", { expression: code, sourceURL: rel });
    if (r.exceptionDetails) throw new Error(`${rel} 注入失败：${r.exceptionDetails.text}`);
  }
}

// 主面板 / 预览浮层两套选择器
const PANEL = `document.querySelector('.host')`;
const pvSel = (sel) =>
  `(document.querySelector('.pv-host') ? document.querySelector('.pv-host').shadowRoot.querySelector(${JSON.stringify(sel)}) : null)`;
// 外层括号不能省：拼上 `.includes(x)` 之后，`a || '' .includes(x)` 会被解析成
// `a || ('' .includes(x))`，只要文本非空就恒为真，断言全部失效。
const pvText = (sel) => `(((${pvSel(sel)}||{}).textContent||''))`;
const panelText = (sel) => `(((${PANEL} ? ${PANEL}.shadowRoot.querySelector(${JSON.stringify(sel)}) : null)||{}).textContent||'')`;

const PV_STATS = `(() => {
  const W = window.__GONGDAN_ASSIST;
  if (!W) return null;
  return window.__GD.preview.stats(W._pv());
})()`;

async function waitFor(p, expr, timeoutMs = 8000, label = expr) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ev(p, expr)) return true;
    await sleep(120);
  }
  throw new Error("等待超时：" + label);
}

/** 真点（走 CDP 输入事件）：文件选择框必须有用户手势 */
async function realClick(p, sel) {
  const pt = await ev(p, `(() => {
    const n = ${sel};
    if (!n) return null;
    const r = n.getBoundingClientRect();
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  if (!pt) throw new Error("点不到：" + sel);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: pt.x, y: pt.y, button: "none" });
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: pt.x, y: pt.y, button: "left", clickCount: 1 });
}

/** 面板上的按钮按文字找（文案会随状态变，按类名找容易点错） */
const panelBtn = (label) =>
  `(() => { const root=${PANEL}.shadowRoot; return [...root.querySelectorAll('button')].find(b=>b.textContent.includes(${JSON.stringify(label)})) || null; })()`;

const pvBtn = (label) =>
  `(() => { const h=document.querySelector('.pv-host'); if(!h) return null; const root=h.shadowRoot; return [...root.querySelectorAll('button')].find(b=>b.textContent.includes(${JSON.stringify(label)})) || null; })()`;

/** 载入台账：拦截文件选择框，直接把 xlsx 塞进去 */
async function loadLedger(p) {
  // 新版 Chrome/Edge 默认不再自动拦截文件选择框，必须显式打开，
  // 否则 Page.fileChooserOpened 根本不来（原生对话框在无头模式下也不会出现）。
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
  const chooser = p.waitFor("Page.fileChooserOpened", 8000);
  await realClick(p, panelBtn("选择台账"));
  const opened = await chooser.catch(() => null);
  if (!opened) {
    const made = await ev(p, `(() => { const h=document.querySelector('.host'); return h ? h.shadowRoot.querySelectorAll('input[type=file]').length : -1; })()`);
    throw new Error("没有拦截到文件选择框（点击后 file input 数=" + made + "）");
  }
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: opened.backendNodeId });
  await waitFor(p, `${panelText(".row .v")}.includes('台账_e2e')`, 8000, "台账读入");
}

/** 打开预览并等它画出来 */
async function openPreview(p) {
  await ev(p, `(${panelBtn("采集本页并预览")} || ${panelBtn("查看采集结果")} || ${panelBtn("进入核对")}).click()`);
  await waitFor(p, `!!${pvSel(".box.open")}`, 6000, "预览打开");
  await sleep(250);
}

(async () => {
  const files = sourceFiles();
  console.log(`注入 ${files.length} 个源码文件`);
  ok(files.includes("src/core/preview.js"), "注入清单里有 core/preview.js");
  ok(files.includes("src/page/preview.js"), "注入清单里有 page/preview.js");

  // ================================================================ 1. 普通表格
  console.log("\n[1] 普通表格：采集 → 预览 → 改 → 删 → 补 → 确认 → 核对");
  {
    const p = await openPage(`${BASE}/mock-gongdan.html`);
    await injectAll(p);
    await ev(p, "window.__GONGDAN_ASSIST.start()");
    await sleep(400);

    ok(
      (await ev(p, `${panelText(".primary")}`)) === "采集本页并预览",
      "主按钮初始文案是「采集本页并预览」",
      await ev(p, `${panelText(".primary")}`)
    );

    await loadLedger(p);

    // 没确认之前，直接调核对入口必须被挡住
    await ev(p, "window.__GONGDAN_ASSIST._runCheck()");
    await sleep(400);
    let s0 = await ev(p, PV_STATS);
    ok(s0 && s0.total === 10, "核对入口先采集了本页 10 条（被闸门挡下并转去预览）", s0);
    ok(await ev(p, `!!${pvSel(".box.open")}`), "未确认就点核对，预览被打开");
    ok((await ev(p, `${PANEL}.shadowRoot.querySelectorAll('.card').length`)) === 0, "未确认时没有出核对结果");

    // 统计区
    const statsText = await ev(p, `${pvText(".stats")}`);
    ok(/10/.test(statsText) && /条记录/.test(statsText), "统计区显示记录数", statsText);
    ok(/1/.test(statsText) && /页已采集/.test(statsText), "统计区显示页数", statsText);

    // 每条的来源页 / 识别方式 / 置信度
    const rowInfo = await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const tr = h.querySelector('tr.row');
      if (!tr) return null;
      const tds = [...tr.children].map(td => td.textContent.trim());
      return { cells: tds, hasPage: /第\\s*1\\s*页/.test(tr.textContent), hasTable: tr.textContent.includes('表格'), hasConf: /\\d+%/.test(tr.textContent) };
    })()`);
    ok(rowInfo && rowInfo.hasPage, "每行都标了来源页", rowInfo);
    ok(rowInfo && rowInfo.hasTable, "每行都标了识别方式", rowInfo);
    ok(rowInfo && rowInfo.hasConf, "每行都标了置信度", rowInfo);

    // 展开第一行，改「办理状态」
    await ev(p, `(() => { const h=document.querySelector('.pv-host').shadowRoot; h.querySelector('tr.row').click(); })()`);
    await sleep(200);
    const detailCount = await ev(p, `document.querySelector('.pv-host').shadowRoot.querySelectorAll('tr.detail input').length`);
    ok(detailCount >= 5, "展开后每个字段都有输入框", detailCount);

    const edited = await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const inputs = [...h.querySelectorAll('tr.detail input')];
      const idx = inputs.findIndex(i => i.value === '处理中');
      if (idx < 0) return { err: '没找到状态字段' };
      const inp = inputs[idx];
      inp.value = '已办结';
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return { idx, value: inp.value };
    })()`);
    ok(edited && !edited.err, "改了一个字段", edited);

    await sleep(300);
    const afterEdit = await ev(p, `(() => {
      const pv = window.__GONGDAN_ASSIST._pv();
      const r = pv.records.find(x => x.pinned && x.state === 'confirmed');
      return r ? { pinned: r.pinned, state: r.state, edited: r.fields.some(f => f.edited), raw: r.fields.filter(f => f.edited).map(f => f.raw) } : null;
    })()`);
    ok(afterEdit && afterEdit.pinned && afterEdit.state === "confirmed", "改过的记录打了人工标记", afterEdit);
    ok(afterEdit && afterEdit.raw.length === 1, "原始识别值被保留下来", afterEdit);
    ok(await ev(p, `(${pvText(".stats")}).includes('人工修改')`), "统计区出现人工修改计数");

    // 删除最后一条
    const beforeDel = (await ev(p, PV_STATS)).active;
    await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const rows = [...h.querySelectorAll('tr.row')];
      const last = rows[rows.length - 1];
      last.querySelector('.op.del').click();
    })()`);
    await sleep(300);
    let s1 = await ev(p, PV_STATS);
    ok(s1.active === beforeDel - 1, "删除后活动记录 -1", { before: beforeDel, after: s1.active });
    ok(s1.deleted === 1, "删除记为已删（软删除）", s1);

    // 撤销删除
    await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      [...h.querySelectorAll('.tab')].find(b => b.textContent.includes('已删')).click();
    })()`);
    await sleep(200);
    await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      h.querySelector('tr.row .op').click();
    })()`);
    await sleep(300);
    ok((await ev(p, PV_STATS)).active === beforeDel, "撤销删除后记录回来了", await ev(p, PV_STATS));

    // 补一条
    await ev(p, `[...document.querySelector('.pv-host').shadowRoot.querySelectorAll('.tab')].find(b=>b.textContent.includes('全部')).click()`);
    await sleep(150);
    await ev(p, `(${pvBtn("补一条漏掉的")}).click()`);
    await sleep(200);
    const addOpen = await ev(p, `!!${pvSel(".addbox.open")}`);
    ok(addOpen, "补录表单展开");

    await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const inputs = [...h.querySelectorAll('.addbox input')];
      inputs[0].value = 'GD20241126099';
      inputs[1].value = '手工补录测试';
      inputs[2].value = '已办结';
      [...h.querySelectorAll('.addbox button')].find(b => b.textContent.includes('加入')).click();
    })()`);
    await sleep(400);
    let s2 = await ev(p, PV_STATS);
    ok(s2.active === beforeDel + 1 && s2.manual === 1, "补录后多了一条手工记录", s2);
    const manualRec = await ev(p, `(() => {
      const r = window.__GONGDAN_ASSIST._pv().records.find(x => x.state === 'manual');
      return r ? { id: r.id.raw, region: r.origin.region, conf: r.conf } : null;
    })()`);
    ok(manualRec && manualRec.id === "GD20241126099", "补录的对齐键正确", manualRec);
    ok(manualRec && manualRec.region === "手工补录", "补录记录标了来源", manualRec);

    // 空对齐键要被挡
    await ev(p, `(${pvBtn("补一条漏掉的")}).click()`);
    await sleep(150);
    await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      [...h.querySelectorAll('.addbox button')].find(b => b.textContent.includes('加入')).click();
    })()`);
    await sleep(200);
    ok((await ev(p, PV_STATS)).active === s2.active, "对齐键为空时不加入");

    // 确认 → 进入核对
    await ev(p, `(${pvSel(".ft .go")}).click()`);
    await waitFor(p, `!${pvSel(".box.open")}`, 6000, "预览关闭");
    await sleep(1200);

    const res = await ev(p, `(() => {
      const W = window.__GONGDAN_ASSIST;
      return {
        confirmed: W._pv().confirmed,
        result: !!W._state.result,
        diffs: W._state.result ? W._state.result.diffs.length : -1,
        stats: W._state.result ? W._state.result.stats : null,
        cards: ${PANEL}.shadowRoot.querySelectorAll('.card').length,
      };
    })()`);
    ok(res.confirmed === true, "预览已确认", res);
    ok(res.result && res.diffs >= 0, "确认后跑出了核对结果", { diffs: res.diffs });
    ok(res.cards > 0 || res.diffs === 0, "结果区有内容", res.cards);

    p.close();
  }

  // ================================================================ 2. 多页
  console.log("\n[2] 多页：翻页后自动接着采，页数跟着涨");
  {
    const p = await openPage(`${BASE}/mock-gongdan.html`);
    await injectAll(p);
    await ev(p, "window.__GONGDAN_ASSIST.start()");
    await sleep(300);
    await loadLedger(p);

    await openPreview(p);
    let s = await ev(p, PV_STATS);
    ok(s.total === 10 && s.pages === 1, "第 1 页采到 10 条 1 页", s);

    // 关掉预览，翻到第 2 页
    await ev(p, `(${pvSel(".hd .x")}).click()`);
    await sleep(300);
    await ev(p, `document.getElementById('next').click()`);
    await waitFor(p, `${JSON.stringify("x")} && window.__GONGDAN_ASSIST._pv().records.length >= 18`, 8000, "第 2 页累积");
    s = await ev(p, PV_STATS);
    ok(s.total === 18, "两页合计 18 条（没有重复计数）", s);
    ok(s.pages === 2, "页数记为 2", s);

    // 打开预览看第 2 页的来源标注
    await ev(p, `(${panelBtn("查看采集结果")} || ${panelBtn("采集本页并预览")}).click()`);
    await waitFor(p, `!!${pvSel(".box.open")}`, 6000, "预览打开");
    await sleep(300);
    const statNums = await ev(p, `(() => { const b=${pvSel(".stats")}; return b ? [...b.querySelectorAll(".stat .n")].map(n => n.textContent) : null; })()`);
    ok(statNums && statNums[1] === "2", "统计区页数为 2", statNums);
    const pageTags = await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const srcs = [...h.querySelectorAll('tr.row .src')].map(n => n.textContent.trim());
      const p2 = srcs.filter(t => /第\\s*2\\s*页/.test(t)).length;
      const p1 = srcs.filter(t => /第\\s*1\\s*页/.test(t)).length;
      return { p1, p2, all: srcs.length };
    })()`);
    ok(pageTags.p1 >= 1 && pageTags.p2 >= 1, "预览里能区分记录来自第几页", pageTags);

    p.close();
  }

  // ================================================================ 3. 卡片式
  console.log("\n[3] 卡片式页面：没有表格也能采到");
  {
    const p = await openPage(`${BASE}/mock-cards.html`);
    await injectAll(p);
    await ev(p, "window.__GONGDAN_ASSIST.start()");
    await sleep(400);

    await openPreview(p);
    const s = await ev(p, PV_STATS);
    ok(s && s.total >= 4, "卡片页采到多条记录", s);

    const how = await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const tr = h.querySelector('tr.row');
      return tr ? tr.textContent : '';
    })()`);
    ok(/卡片/.test(how), "识别方式显示为卡片", how.slice(0, 80));

    const conf = await ev(p, `(() => {
      const pv = window.__GONGDAN_ASSIST._pv();
      return pv.records.slice(0, 5).map(r => r.conf);
    })()`);
    ok(conf.every((c) => typeof c === "number" && c <= 1), "置信度是 0~1 的数", conf);
    ok(conf.some((c) => c < 1), "卡片式识别的置信度低于 1（不是假装满分）", conf);

    // 卡片页也能改
    await ev(p, `(() => { document.querySelector('.pv-host').shadowRoot.querySelector('tr.row').click(); })()`);
    await sleep(200);
    ok(
      (await ev(p, `document.querySelector('.pv-host').shadowRoot.querySelectorAll('tr.detail input').length`)) >= 2,
      "卡片记录也能展开编辑"
    );

    p.close();
  }

  // ================================================================ 4. 动态加载
  console.log("\n[4] 动态加载：同一页追加数据，人工修改不被冲掉");
  {
    const p = await openPage(`${BASE}/mock-dynamic.html`);
    await injectAll(p);
    await ev(p, "window.__GONGDAN_ASSIST.start()");
    await sleep(400);

    await openPreview(p);
    let s = await ev(p, PV_STATS);
    ok(s.total === 3, "初始采到 3 条", s);

    // 改第 1 条的事项名
    await ev(p, `(() => { document.querySelector('.pv-host').shadowRoot.querySelector('tr.row').click(); })()`);
    await sleep(200);
    const mark = await ev(p, `(() => {
      const h = document.querySelector('.pv-host').shadowRoot;
      const inp = [...h.querySelectorAll('tr.detail input')].find(i => i.value.includes('楼道堆物'));
      if (!inp) return null;
      inp.value = '楼道堆物（人工核对过）';
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return inp.value;
    })()`);
    ok(!!mark, "在预览里改了一条", mark);

    // 关掉预览，点「加载更多」
    await ev(p, `(${pvSel(".hd .x")}).click()`);
    await sleep(300);
    await ev(p, "document.getElementById('more').click()");
    await waitFor(p, `window.__GONGDAN_ASSIST._pv().records.length >= 5`, 8000, "加载更多后累积");
    s = await ev(p, PV_STATS);
    ok(s.total === 5, "加载更多后共计 5 条", s);
    ok(s.pages === 1, "同一页追加不算新页", s);

    const kept = await ev(p, `(() => {
      const r = window.__GONGDAN_ASSIST._pv().records.find(x => x.pinned);
      return r ? { v: r.fields.map(f => f.v).join('|'), auto: !!r.auto, seen: r.seen || 1 } : null;
    })()`);
    ok(kept && kept.v.includes("人工核对过"), "重扫后人工改的值还在", kept);
    ok(kept && kept.auto, "自动识别的原值被留在 auto 里", kept);

    // 再开预览，看是否提示"确认失效"
    await ev(p, `(${panelBtn("查看采集结果")} || ${panelBtn("采集本页并预览")}).click()`);
    await waitFor(p, `!!${pvSel(".box.open")}`, 6000, "预览打开");
    await sleep(200);
    const statsNow = await ev(p, PV_STATS);
    ok(statsNow.total === 5 && statsNow.edited === 1, "预览里 5 条、其中 1 条人工改过", statsNow);

    // 重新采集：只清机器采的，人工改的必须留下
    await ev(p, `(${pvBtn("返回重新采集")}).click()`);
    await sleep(900);
    const after = await ev(p, PV_STATS);
    ok(after.total === 5, "重采后当前页重新采到，人工那条仍算在里面", after);
    ok(
      await ev(p, `(() => {
        const pv = window.__GONGDAN_ASSIST._pv();
        return pv.records.some(r => r.pinned && r.fields.some(f => String(f.v).includes('人工核对过')));
      })()`),
      "重新采集保留了人工修改"
    );
    ok(after.pages === 1, "重采后重新记页（当前页已重新采到）", after);

    p.close();
  }

  // ================================================================ 5. 空数据兜底
  console.log("\n[5] 空页面：不假装成功");
  {
    const p = await openPage(`${BASE}/mock-kv.html`);
    await injectAll(p);
    await ev(p, "window.__GONGDAN_ASSIST.start()");
    await sleep(400);
    // 键值页本来能采到东西，这里只验"预览能打开且不报错"
    const started = await ev(p, `(() => {
      try { window.__GONGDAN_ASSIST._openPreview(); return 'ok'; } catch (e) { return String(e && e.message); }
    })()`);
    ok(started === "ok", "预览能在非表格页面打开且无异常", started);
    const hasBox = await ev(p, `!!${pvSel(".box")}`);
    ok(hasBox, "预览容器存在");
    p.close();
  }

  console.log("\n----------------------------------------");
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) process.exit(1);
})().catch((e) => {
  console.error("E2E_FAIL " + (e && e.stack ? e.stack : e.message));
  process.exit(1);
});

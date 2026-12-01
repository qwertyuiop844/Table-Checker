/**
 * e2e_viewport.js —— "只读屏幕上真的显示出来的" + 预览浮层能拖动
 *
 * 用 _dev/mock-wide.html：24 列 × 60 行，外层 620×380 的滚动容器，
 * 左侧编号列 sticky 固定。屏幕上大约只看得见 6 列、14 行。
 *
 * 要验的四件事：
 *   [1] 采集到的行数 ≈ 屏幕上看得见的行数，不是 60 行
 *   [2] 采集到的列数 ≈ 屏幕上看得见的列数，不是 24 列
 *   [3] 横滑之后新列会接上，原来采到的列不丢（编号列还在）
 *   [4] 预览浮层标题栏能拖动，且拖不出屏幕
 *
 * 用法：node e2e_viewport.js [端口]
 */
"use strict";

const fs = require("fs");
const path = require("path");
const { CDP, browserWs } = require("./cdp");

const PORT = Number(process.argv[2] || 9251);
const BASE = "http://127.0.0.1:8765";
const EXT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function ok(cond, msg, extra) {
  if (cond) {
    pass++;
    console.log("  ✓ " + msg);
  } else {
    fail++;
    console.log("  ✗ " + msg + (extra === undefined ? "" : "  →  " + JSON.stringify(extra)));
  }
}

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  if (!m) throw new Error("background.js 里没找到 FILES");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

const CHROME_STUB = `
(() => {
  const KEY = "__stub_storage__";
  const readAll = () => { try { return JSON.parse(sessionStorage.getItem(KEY) || "{}"); } catch (e) { return {}; } };
  const writeAll = (o) => sessionStorage.setItem(KEY, JSON.stringify(o));
  window.chrome = window.chrome || {};
  window.chrome.storage = {
    local: {
      get(keys) {
        const all = readAll();
        if (keys == null) return Promise.resolve(Object.assign({}, all));
        const list = Array.isArray(keys) ? keys : [keys];
        const out = {};
        for (const k of list) if (k in all) out[k] = all[k];
        return Promise.resolve(out);
      },
      set(obj) { const all = readAll(); Object.assign(all, obj); writeAll(all); return Promise.resolve(); },
      remove(keys) {
        const all = readAll();
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) delete all[k];
        writeAll(all); return Promise.resolve();
      },
      clear() { writeAll({}); return Promise.resolve(); },
    },
  };
})();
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
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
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

async function waitFor(p, expr, timeoutMs = 8000, label = expr) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await ev(p, expr)) return true;
    await sleep(120);
  }
  throw new Error("等待超时：" + label);
}

const PANEL = `document.querySelector('.host')`;
const ROOT = `(${PANEL} ? ${PANEL}.shadowRoot : null)`;
const panelBtn = (label) =>
  `(() => { const r = ${ROOT}; return r ? ([...r.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}) || null) : null; })()`;

/** 当前预览里的记录形状 */
const SHAPE = `(() => {
  const W = window.__GONGDAN_ASSIST;
  if (!W) return null;
  const pv = W._pv();
  const s = window.__GD.preview.stats(pv);
  const recs = pv.records || [];
  const widths = recs.map(r => (r.fields || []).length);
  const first = recs[0] || null;
  return {
    total: s.total,
    cols: widths.length ? Math.max.apply(null, widths) : 0,
    minCols: widths.length ? Math.min.apply(null, widths) : 0,
    headers: first ? first.fields.map(f => f.k) : [],
    firstId: first && first.id ? first.id.raw : "",
    idsNonEmpty: recs.filter(r => r.fields && String(r.fields[0].v || "").trim()).length,
  };
})()`;

(async () => {
  const browser = await new CDP(await browserWs(PORT)).connect();
  const p = await openPage(`${BASE}/mock-wide.html`);
  await injectAll(p);
  await ev(p, "window.__GONGDAN_ASSIST.start()");
  await sleep(300);

  // 页面自身的尺寸先记下来，用来算"屏幕上看得见多少"
  const geom = await ev(p, `(() => {
    const box = document.getElementById('box');
    const r = box.getBoundingClientRect();
    const rows = [...document.querySelectorAll('tbody tr')];
    const rowH = rows[0].getBoundingClientRect().height;
    const cols = [...document.querySelectorAll('thead th')];
    const colW = cols[1].getBoundingClientRect().width;
    return {
      boxW: Math.round(r.width), boxH: Math.round(r.height),
      rowH: Math.round(rowH), colW: Math.round(colW),
      totalRows: rows.length, totalCols: cols.length,
      viewRows: Math.ceil(r.height / rowH),
      viewCols: Math.floor(r.width / colW),
    };
  })()`);
  console.log(
    `  页面：${geom.totalRows} 行 × ${geom.totalCols} 列；` +
      `屏幕内约 ${geom.viewRows} 行 × ${geom.viewCols} 列`
  );
  ok(geom.totalCols === 24, "测试页有 24 列", geom.totalCols);
  ok(geom.totalRows === 60, "测试页有 60 行", geom.totalRows);

  // 点主按钮：采集本页并预览
  await ev(p, `(${panelBtn("采集本页并预览")} || ${panelBtn("查看采集结果")}).click()`);
  await waitFor(p, `(${SHAPE}) && (${SHAPE}).total > 0`, 10000, "采到记录");
  await sleep(900);
  const s1 = await ev(p, SHAPE);

  console.log("\n[1] 只读屏幕上看得见的行");
  ok(s1.total < geom.totalRows, `没有把 60 行全读进来（读到 ${s1.total} 条）`, s1);
  ok(
    s1.total <= geom.viewRows + 3,
    `条数接近屏幕容量（读到 ${s1.total}，屏幕约 ${geom.viewRows} 行）`,
    s1.total
  );
  ok(s1.total >= 5, "至少读到了几行", s1.total);

  console.log("\n[2] 只读屏幕上看得见的列");
  ok(s1.cols < geom.totalCols, `没有把 24 列全读进来（读到 ${s1.cols} 列）`, s1.cols);
  ok(s1.cols <= geom.viewCols + 2, `列数接近屏幕容量（${s1.cols} 列，屏幕约 ${geom.viewCols} 列）`, s1.cols);
  ok(s1.cols >= 2, "至少读到编号列和一期数据", s1.cols);

  console.log("\n[3] 横滑之后：新列接上、老列不丢");
  await ev(p, `(() => { const b = document.getElementById('box'); b.scrollLeft = 700; b.dispatchEvent(new Event('scroll', {bubbles:true})); })()`);
  await sleep(1800);
  const s2 = await ev(p, SHAPE);
  ok(s2.cols > s1.cols, `列变多了（${s1.cols} → ${s2.cols}）`, { before: s1.cols, after: s2.cols });
  ok(s2.total >= s1.total, `条数没减少（${s1.total} → ${s2.total}）`, { before: s1.total, after: s2.total });
  ok(
    s2.idsNonEmpty === s2.total,
    "每条都还带着编号（左侧固定列没被裁掉）",
    { ids: s2.idsNonEmpty, total: s2.total }
  );

  console.log("\n[4] 纵向滚动：屏幕外的行滚进来才采");
  await ev(p, `(() => { const b = document.getElementById('box'); b.scrollTop = 600; b.dispatchEvent(new Event('scroll', {bubbles:true})); })()`);
  await sleep(1800);
  const s3 = await ev(p, SHAPE);
  ok(s3.total > s2.total, `条数增加了（${s2.total} → ${s3.total}）`, { before: s2.total, after: s3.total });
  ok(s3.total < geom.totalRows, "仍然没有把 60 行全读进来", s3.total);

  console.log("\n[5] 预览浮层能拖动");
  const boxSel = `document.querySelector('.pv-host').shadowRoot.querySelector('.box')`;
  const r1 = await ev(p, `(() => { const b = ${boxSel}; const r = b.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  ok(r1 && r1.w > 0, "预览浮层是显示的", r1);
  const hd = await ev(p, `(() => {
    const b = ${boxSel};
    const h = b.querySelector('.hd');
    const r = h.getBoundingClientRect();
    return { x: Math.round(r.left + 60), y: Math.round(r.top + r.height / 2) };
  })()`);
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: hd.x, y: hd.y, button: "none" });
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: hd.x, y: hd.y, button: "left", clickCount: 1 });
  for (const k of [0.3, 0.6, 1]) {
    await p.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: Math.round(hd.x - 120 * k),
      y: Math.round(hd.y + 70 * k),
      button: "left",
    });
    await sleep(40);
  }
  await p.send("Input.dispatchMouseEvent", {
    type: "mouseReleased",
    x: hd.x - 120,
    y: hd.y + 70,
    button: "left",
    clickCount: 1,
  });
  await sleep(300);
  const r2 = await ev(p, `(() => { const b = ${boxSel}; const r = b.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }; })()`);
  // 浮层几乎占满窗口宽度，左边只剩几十像素，往左拖会被夹在 0 —— 那是对的。
  // 所以期望值取"夹紧后的位置"，否则这条断言测的是窗口宽度，不是拖动。
  const expL = Math.max(0, r1.l - 120);
  ok(Math.abs(r2.l - expL) <= 8, `横向跟着鼠标走（${r1.l} → ${r2.l}，夹到 ${expL}）`, { r1, r2 });
  ok(Math.abs(r2.t - (r1.t + 70)) <= 8, `纵向跟着鼠标走了（${r1.t} → ${r2.t}）`, { r1, r2 });
  ok(r2.w === r1.w && r2.h === r1.h, "拖动没有改变浮层大小", { r1, r2 });

  console.log("\n[6] 拖到屏幕外会被拉住");
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: r2.l + 60, y: r2.t + 20, button: "left", clickCount: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: -400, y: -400, button: "left" });
  await sleep(60);
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: -400, y: -400, button: "left", clickCount: 1 });
  await sleep(250);
  const r3 = await ev(p, `(() => { const b = ${boxSel}; const r = b.getBoundingClientRect(); return { l: Math.round(r.left), t: Math.round(r.top) }; })()`);
  ok(r3.l >= 0 && r3.t >= 0, `没有跑到屏幕左上角外面（${r3.l}, ${r3.t}）`, r3);

  console.log(`\n结果：${pass} 项通过，${fail} 项失败\n`);
  p.close();
  browser.close();
  process.exitCode = fail ? 1 : 0;
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});

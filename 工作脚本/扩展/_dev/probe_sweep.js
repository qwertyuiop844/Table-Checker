/**
 * probe_sweep.js —— 自动读全表能不能真的读全
 *
 * 用 _dev/mock-wide.html：60 行 × 24 列，外面套一个 620×380 的滚动容器。
 * 屏幕上只看得见 14 行左右，原来的做法是"用户自己滚，我们找空隙采样"，
 * 读到多少看运气。现在点「自动读全表」应该一次读满 60 行。
 *
 * 验四件事：
 *   [1] 读到的条数 = 60（不漏）
 *   [2] 没有重复（不是把同一行加了好几遍）
 *   [3] 读完把页面滚回原来的位置
 *   [4] 中途能停下来
 *
 * 用法：node probe_sweep.js [调试端口]
 * 前置：cd _dev && python -m http.server 8765 --bind 127.0.0.1
 *       msedge --headless=new --remote-debugging-port=9251 --user-data-dir=...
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
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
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

const ROOT = `(() => { const h = document.querySelector('.host'); return h ? h.shadowRoot : null; })()`;
const btn = (label) =>
  `(() => { const r = ${ROOT}; if (!r) return null; return [...r.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}) || null; })()`;

const SWEEP_LABEL = `(() => { const r = ${ROOT}; if (!r) return ''; const b = [...r.querySelectorAll('button')].find(x => /自动读全表|停止读取/.test(x.textContent)); return b ? b.textContent.trim() : ''; })()`;

const SHAPE = `(() => {
  const W = window.__GONGDAN_ASSIST;
  if (!W) return null;
  const pv = W._pv();
  const s = window.__GD.preview.stats(pv);
  const recs = pv.records || [];
  const ids = recs.map(r => (r.fields && r.fields[0] ? String(r.fields[0].v || '').trim() : '')).filter(Boolean);
  const uniq = new Set(ids);
  return { total: s.total, active: s.active, ids: ids.length, uniq: uniq.size, sample: ids.slice(0, 3) };
})()`;

const waitIdle = async (p, timeoutMs) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const label = await ev(p, SWEEP_LABEL);
    if (label === "自动读全表") return true;
    await sleep(250);
  }
  return false;
};

(async () => {
  const browser = await new CDP(await browserWs(PORT)).connect();
  const p = await openPage(`${BASE}/mock-wide.html`);
  await injectAll(p);
  await ev(p, "window.__GONGDAN_ASSIST.start()");
  await sleep(400);

  const geom = await ev(p, `(() => {
    const box = document.getElementById('box');
    const rows = [...document.querySelectorAll('tbody tr')];
    const h = rows[0].getBoundingClientRect().height;
    return { totalRows: rows.length, viewRows: Math.ceil(box.clientHeight / h), maxScroll: box.scrollHeight - box.clientHeight };
  })()`);
  console.log(`  测试页：${geom.totalRows} 行，屏幕内约 ${geom.viewRows} 行，可滚 ${geom.maxScroll}px`);

  console.log("\n[1] 点一下「自动读全表」");
  const hasBtn = await ev(p, `Boolean(${btn("自动读全表")})`);
  ok(hasBtn, "面板上有「自动读全表」按钮");
  if (!hasBtn) {
    console.log("\n结果：按钮都没找到，后面的不用测了");
    process.exit(1);
  }
  await ev(p, `(() => { const b = document.getElementById('box'); b.scrollTop = 0; })()`);
  await ev(p, `${btn("自动读全表")}.click()`);
  await sleep(600);
  const during = await ev(p, SWEEP_LABEL);
  ok(during === "停止读取", `读的过程中按钮变成「停止读取」（实际：${during}）`);

  const idle = await waitIdle(p, 90000);
  ok(idle, "读完了，按钮变回「自动读全表」");
  await sleep(500);

  const s = await ev(p, SHAPE);
  console.log(`  读到：${s.total} 条（编号去重后 ${s.uniq} 个）`);
  ok(s.total >= geom.totalRows * 0.95, `读全了（${s.total} / ${geom.totalRows}）`, s);
  ok(s.uniq === s.total, "没有重复行（编号去重数 = 总条数）", s);
  ok(s.uniq === geom.totalRows, `每一行都在（${s.uniq} 个不同编号 / 页面 ${geom.totalRows} 行）`, s);

  console.log("\n[2] 页面要滚回原位");
  const pos = await ev(p, `(() => { const b = document.getElementById('box'); return { top: Math.round(b.scrollTop) }; })()`);
  ok(pos.top === 0, `读完回到起点（scrollTop=${pos.top}）`, pos);

  console.log("\n[3] 中途能停");
  await ev(p, `window.__GONGDAN_ASSIST._reset(false)`);
  await sleep(300);
  await ev(p, `${btn("自动读全表")}.click()`);
  await sleep(1200);
  await ev(p, `${btn("停止读取")}.click()`);
  await sleep(1500);
  const stoppedLabel = await ev(p, SWEEP_LABEL);
  ok(stoppedLabel === "自动读全表", `停下后按钮恢复（实际：${stoppedLabel}）`);
  const s2 = await ev(p, SHAPE);
  ok(s2.total > 0 && s2.total < geom.totalRows, `停下时是"读了一部分"（${s2.total} 条）`, s2);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("探针异常：", e && e.stack ? e.stack : e);
  process.exit(2);
});

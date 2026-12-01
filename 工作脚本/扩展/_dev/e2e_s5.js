/**
 * e2e_s5.js —— S5（Excel 解析 + 核对引擎）在真实浏览器里跑一遍
 *
 * 用的测试数据是 _dev/fixtures/台账_S5.xlsx（手工造，见 make_s5_fixture.py），
 * 网页是 _dev/mock-gongdan.html。期望结果写死在下面 EXPECT 里，
 * 不是在浏览器里跑完再抄回来的——那样只能证明"程序稳定"，证明不了"结论对"。
 *
 * 覆盖：
 *   [1] 多工作表 / 两行表头 / 隐藏行列 / 日期金额百分比 / 批注 / 公式
 *   [2] 没在预览里确认，核对入口必须拦住
 *   [3] 七类差异的数量（手工期望）
 *   [4] 每条差异的五要素：网页值 / 台账值 / 字段 / 类型 / 证据 / 需复核
 *   [5] 字段映射：勾选框、键按钮、改一列立刻重算
 *   [6] 映射保存到本地存储
 *   [7] 同一文件里换工作表
 *   [8] 点「导出报告」→ 真落盘 → 用 python 读回来验分表
 *   [9] 刷新页面后，保存的映射自动套用
 *
 * 用法：
 *   node e2e_s5.js [调试端口]
 * 前置：
 *   cd _dev && python -m http.server 8765 --bind 127.0.0.1
 *   msedge --headless=new --remote-debugging-port=9251 ...
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const { CDP, browserWs } = require("./cdp");

const PORT = Number(process.argv[2] || 9251);
const BASE = "http://127.0.0.1:8765";
const EXT = path.resolve(__dirname, "..");
const LEDGER = path.resolve(__dirname, "fixtures", "台账_S5.xlsx");
const OUT = path.resolve(__dirname, "out", "s5_export");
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

/** 手写期望：与 _dev/s5_engine_test.js 的 EXPECT 一致，方便对账 */
const EXPECT = {
  ledgerCount: 12,
  systemCount: 10,
  same: 7,
  missingInLedger: 1,
  extraInLedger: 2,
  fieldError: 2,
  duplicate: 1,
  unmatched: 0,
  needReview: 1,
};

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  if (!m) throw new Error("background.js 里没找到 FILES");
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/**
 * chrome.storage 的替身。
 * 存在 sessionStorage 里而不是普通变量——第 [9] 组要刷新页面，
 * 只有 sessionStorage 能活过 reload，才能真正验证"下次打开自动套用"。
 */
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
        writeAll(all);
        return Promise.resolve();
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

const PANEL = `document.querySelector('.host')`;
const ROOT = `(${PANEL} ? ${PANEL}.shadowRoot : null)`;
const panelText = (sel) => `(((${PANEL} ? ${PANEL}.shadowRoot.querySelector(${JSON.stringify(sel)}) : null)||{}).textContent||'')`;
const panelAll = (sel) =>
  `(() => { const r = ${ROOT}; return r ? [...r.querySelectorAll(${JSON.stringify(sel)})].map(n => n.textContent.trim()) : []; })()`;

const pvRoot = `(document.querySelector('.pv-host') ? document.querySelector('.pv-host').shadowRoot : null)`;
const pvSel = (sel) => `((${pvRoot}) ? (${pvRoot}).querySelector(${JSON.stringify(sel)}) : null)`;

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

const panelBtn = (label) =>
  `(() => { const r = ${ROOT}; return r ? ([...r.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(label)}) || null) : null; })()`;

async function loadLedger(p) {
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true }).catch(() => {});
  const chooser = p.waitFor("Page.fileChooserOpened", 8000);
  // 没选过台账时按钮叫「选择台账」，选过（或从上次恢复）之后叫「换一个」
  const hasLedger = await ev(p, `!!${panelBtn("换一个")}`);
  await realClick(p, panelBtn(hasLedger ? "换一个" : "选择台账"));
  const opened = await chooser.catch(() => null);
  if (!opened) throw new Error("没有拦截到文件选择框");
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: opened.backendNodeId });
  await waitFor(p, `${panelText(".row .v")}.includes('台账_S5')`, 8000, "台账读入");
  await sleep(300);
}

const STATS = `(() => {
  const r = window.__GONGDAN_ASSIST._state.result;
  if (!r) return null;
  return { stats: r.stats, types: r.diffs.map(d => d.type), kinds: r.diffs.map(d => d.kind),
           oids: r.diffs.map(d => d.orderId) };
})()`;

function countBy(types) {
  const out = {};
  for (const t of types || []) out[t] = (out[t] || 0) + 1;
  return out;
}

/** 读下载目录里最新的报告文件 */
function newestReport(dir) {
  let best = null;
  for (const n of fs.readdirSync(dir)) {
    if (!/^核对报告_.*\.xlsx$/.test(n)) continue;
    const f = path.join(dir, n);
    const st = fs.statSync(f);
    if (!best || st.mtimeMs > best.mtimeMs) best = { name: n, file: f, size: st.size, mtimeMs: st.mtimeMs };
  }
  return best;
}

/** 用 python 直接读 xlsx 的 sheet 名（不依赖本项目的读取器，交叉验证） */
function sheetNamesOf(file) {
  const py = [
    "import sys, zipfile, re",
    "z = zipfile.ZipFile(sys.argv[1])",
    "x = z.read('xl/workbook.xml').decode('utf-8')",
    "print('\\n'.join(re.findall(r'<sheet[^>]*name=\"([^\"]+)\"', x)))",
  ].join("\n");
  const env = Object.assign({}, process.env, { PYTHONIOENCODING: "utf-8" });
  let r = spawnSync("python", ["-c", py, file], { encoding: "utf8", env });
  if (r.status !== 0) r = spawnSync("py", ["-c", py, file], { encoding: "utf8", env });
  if (r.status !== 0) return null;
  return String(r.stdout || "").split(/\r?\n/).filter(Boolean);
}

(async () => {
  const files = sourceFiles();
  console.log(`注入 ${files.length} 个源码文件`);
  for (const f of ["core/workbook.js", "core/mapping.js", "core/rules.js", "core/match.js", "core/diff.js", "core/engine.js"]) {
    ok(files.includes("src/" + f), `注入清单里有 ${f}`);
  }

  fs.mkdirSync(OUT, { recursive: true });
  for (const n of fs.readdirSync(OUT)) fs.unlinkSync(path.join(OUT, n));
  const browser = await new CDP(await browserWs(PORT)).connect();
  await browser.send("Browser.setDownloadBehavior", {
    behavior: "allow",
    downloadPath: OUT,
    eventsEnabled: true,
  });

  const p = await openPage(`${BASE}/mock-gongdan.html`);
  // 只读屏幕内的行，测试结果不能再受 headless 默认窗口大小影响。
  await p.send("Emulation.setDeviceMetricsOverride", {
    width: 1400,
    height: 905,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(500);
  await injectAll(p);
  await ev(p, "window.__GONGDAN_ASSIST.start()");
  await sleep(500);

  // ============================================================ 1. 台账解析
  console.log("\n[1] 台账解析：多工作表 / 两行表头 / 隐藏行列 / 格式 / 批注 / 公式");
  {
    await loadLedger(p);

    const ledgerLine = await ev(p, panelAll(".row .v"));
    ok(/台账_S5\.xlsx/.test(ledgerLine[0] || ""), "面板显示台账文件名", ledgerLine[0]);
    ok(
      String(ledgerLine[0]).includes(`${EXPECT.ledgerCount} 条`),
      `读到 ${EXPECT.ledgerCount} 条数据（隐藏行照样算）`,
      ledgerLine[0]
    );
    ok(/工单编号/.test(ledgerLine[0] || ""), "自动识别出按「工单编号」匹配", ledgerLine[0]);

    // 工作表下拉：三张表都在，当前是数据表而不是第一张「说明」
    const sheets = await ev(p, `(() => {
      const r = ${ROOT};
      const s = r.querySelector('.pairbox select.sheet');
      if (!s) return null;
      return { display: s.style.display, value: s.value, opts: [...s.options].map(o => o.value) };
    })()`);
    ok(sheets && sheets.display !== "none", "有工作表下拉（多工作表的文件才显示）", sheets);
    ok(sheets && sheets.value === "工单台账", "默认选中「工单台账」，不是第一张「说明」", sheets && sheets.value);
    ok(sheets && sheets.opts.length === 2, "下拉只列能读出数据的表（「说明」没数据，不列）", sheets && sheets.opts);

    // 台账模型：日期、金额、百分比、隐藏列、批注、公式
    const model = await ev(p, `(() => {
      const m = window.__GONGDAN_ASSIST._state.ledger.model;
      const r = m.records.find(x => x.cells[0] === 'GD20241126001');
      const aux = m.columns.filter(c => c.kind === 'aux').map(c => ({ name: c.name, hidden: c.hidden }));
      const comments = m.records.filter(x => x.notes && Object.keys(x.notes).length)
        .map(x => ({ id: x.cells[0], notes: x.notes }));
      return {
        headerIndex: m.headerIndex,
        cols: m.columns.map(c => ({ name: c.name, kind: c.kind, type: c.type, hidden: c.hidden })),
        aux,
        hiddenRows: m.records.filter(x => x.hidden).map(x => x.cells[0]),
        date: r.cells[6], amount: [r.cells[5], r.display[5], r.display[6]],
        rate: r.cells[7], formula: r.formulas && r.formulas[9], formulaVal: r.cells[9],
        comments,
        warnings: m.warnings,
      };
    })()`);

    ok(model.headerIndex === 2, "表头在第 3 行（上面是合并标题与分组）", model.headerIndex + 1);
    ok(model.date === "2026-11-01", "日期序列号转成 2026-11-01", model.date);
    ok(model.amount[0] === "1200" && /1,200\.00/.test(model.amount[1] || ""), "金额：原始值留数值，显示值带千分位", model.amount);
    ok(/2026-11-01/.test(model.amount[2] || ""), "日期显示值是人类能读的年月日", model.amount[2]);
    ok(model.rate === "6.45%", "百分比换算成 6.45%（不按显示位数取整）", model.rate);
    ok(model.formula === "F4*1" && model.formulaVal === "1200", "公式：留公式文本，取缓存结果", [model.formula, model.formulaVal]);
    ok(model.hiddenRows.length === 1, "隐藏行仍然是业务数据，只标 hidden", model.hiddenRows);
    ok(
      model.aux.length >= 1 && model.aux.some((c) => c.hidden),
      "隐藏列「内部备注」归为辅助信息，不参与核对",
      model.aux
    );
    ok(
      model.comments.length === 2 && model.comments.every((c) => Object.keys(c.notes).length > 0),
      "读到 2 条单元格批注",
      model.comments
    );
    ok(
      !JSON.stringify(model.cols).includes("已与财务核对"),
      "批注文字没有混进列值/数据"
    );
  }

  // ============================================================ 2. 闸门
  console.log("\n[2] 没确认采集结果，核对入口必须拦住");
  {
    await ev(p, "window.__GONGDAN_ASSIST._runCheck()");
    await sleep(500);
    ok(await ev(p, `!!${pvSel(".box.open")}`), "点核对被转去采集预览");
    ok((await ev(p, `${ROOT}.querySelectorAll('.card').length`)) === 0, "没确认就不出核对结论");
    const pvS = await ev(p, `window.__GD.preview.stats(window.__GONGDAN_ASSIST._pv())`);
    ok(pvS && pvS.total === EXPECT.systemCount, `这一屏采到 ${EXPECT.systemCount} 条`, pvS && pvS.total);
  }

  // ============================================================ 3. 确认 → 七类结果
  console.log("\n[3] 确认采集 → 七类差异（数量是手写期望）");
  {
    const go = `(() => { const r = ${pvRoot}; return r ? [...r.querySelectorAll('button')].find(b => b.classList.contains('go')) : null; })()`;
    ok(await ev(p, `!(${go} || {}).disabled`), "确认按钮可按（没有阻断项）");
    await realClick(p, go);
    await waitFor(p, `${ROOT}.querySelectorAll('.card').length > 0`, 8000, "出差异");
    await sleep(400);

    const got = await ev(p, STATS);
    ok(got !== null, "拿到了核对结果");
    const s = got.stats;
    ok(s.systemCount === EXPECT.systemCount, `网页 ${EXPECT.systemCount} 条`, s.systemCount);
    ok(s.ledgerCount === EXPECT.ledgerCount, `台账 ${EXPECT.ledgerCount} 条`, s.ledgerCount);
    ok(s.same === EXPECT.same, `完全一致 ${EXPECT.same} 条`, s.same);
    ok(s.missingInLedger === EXPECT.missingInLedger, `Excel 漏录 ${EXPECT.missingInLedger} 条（004 没录）`, s.missingInLedger);
    ok(s.extraInLedger === EXPECT.extraInLedger, `忘删 ${EXPECT.extraInLedger} 条（098/099）`, s.extraInLedger);
    ok(s.fieldError === EXPECT.fieldError, `字段错误 ${EXPECT.fieldError} 条（003 状态 / 006 诉求）`, s.fieldError);
    ok(s.duplicate === EXPECT.duplicate, `重复记录 ${EXPECT.duplicate} 条（005 录两遍）`, s.duplicate);
    ok(s.unmatched === 0, "没有硬配（无法匹配 0 条）", s.unmatched);
    ok(s.needReview === EXPECT.needReview, `需复核 ${EXPECT.needReview} 条（006 诉求被改写过）`, s.needReview);

    // 界面上是不是也这么显示
    const chips = await ev(p, panelAll(".chips .chip"));
    const chipText = chips.join(" | ");
    ok(chips.some((t) => t.includes(`一致 ${EXPECT.same}`)), "面板 chip：一致 7", chipText);
    ok(chips.some((t) => t.includes(`漏录 ${EXPECT.missingInLedger}`)), "面板 chip：漏录 1", chipText);
    ok(
      chips.some((t) => t.includes(`忘删 ${EXPECT.extraInLedger}`)),
      "面板 chip：忘删 2",
      { chips, kinds: got.kinds, types: got.types }
    );
    ok(chips.some((t) => t.includes(`字段错误 ${EXPECT.fieldError}`)), "面板 chip：字段错误 2", chipText);
    ok(chips.some((t) => t.includes(`重复 ${EXPECT.duplicate}`)), "面板 chip：重复 1", chipText);
    ok(chips.some((t) => t.includes(`需复核 ${EXPECT.needReview}`)), "面板 chip：需复核 1", chipText);
    ok((await ev(p, panelAll(".card")).then((a) => a.length)) === 6, "差异卡片 6 张（1+2+2+1）");
  }

  // ============================================================ 4. 五要素
  console.log("\n[4] 每条差异的五要素：网页值 / 台账值 / 字段 / 类型 / 证据 / 需复核");
  {
    const cards = await ev(p, `(() => {
      const r = ${ROOT};
      return [...r.querySelectorAll('.card')].map(c => ({
        tag: (c.querySelector('.tag') || {}).textContent || '',
        oid: (c.querySelector('.oid') || {}).textContent || '',
        need: !!c.querySelector('.need'),
        msg: (c.querySelector('.msg') || {}).textContent || '',
        metas: [...c.querySelectorAll('.meta')].map(m => m.textContent),
        sug: (c.querySelector('.sug') || {}).textContent || '',
        sugs: [...c.querySelectorAll('.sug')].map(n => n.textContent),
      }));
    })()`);

    const statusCard = cards.find((c) => c.oid === "GD20241126003");
    ok(statusCard && statusCard.tag === "字段内容错误", "003 被判成「字段内容错误」", statusCard && statusCard.tag);
    ok(
      statusCard && statusCard.metas.some((t) => /网页/.test(t) && /待处理/.test(t)),
      "卡片上写了网页原始值（待处理）",
      statusCard && statusCard.metas
    );
    ok(
      statusCard && statusCard.metas.some((t) => /台账/.test(t) && /已提交/.test(t)),
      "卡片上写了台账原始值（已提交）",
      statusCard && statusCard.metas
    );
    ok(statusCard && /状态/.test(statusCard.msg), "写明了差在哪个字段（状态）", statusCard && statusCard.msg);
    ok(
      statusCard && statusCard.metas.some((t) => /台账\s*第\s*\d+\s*行/.test(t)),
      "证据指到台账具体行号",
      statusCard && statusCard.metas
    );
    ok(
      statusCard && statusCard.metas.some((t) => /网页\s*第\s*1\s*页/.test(t)),
      "证据指到网页页码",
      statusCard && statusCard.metas
    );
    ok(statusCard && /判定：/.test(statusCard.metas.join("")), "写了判定规则", statusCard && statusCard.metas);
    ok(
      statusCard && statusCard.sugs.some((t) => t.startsWith("→")),
      "给了处理建议（以 → 开头的那一行）",
      statusCard && statusCard.sugs
    );

    const fuzzy = cards.find((c) => c.oid === "GD20241126006");
    ok(fuzzy && fuzzy.need, "006 被标「需复核」", fuzzy && fuzzy.need);
    ok(
      fuzzy && fuzzy.metas.some((t) => /批注/.test(t) && /匿名/.test(t)),
      "台账里那条批注作为证据展示（并注明不参与核对）",
      fuzzy && fuzzy.metas
    );

    const miss = cards.find((c) => c.oid === "GD20241126004");
    ok(miss && miss.tag === "漏录", "004 判成「漏录」", miss && miss.tag);
    ok(miss && !miss.need, "漏录不需要人工复核（编号明确缺失）", miss && miss.need);

    const extras = cards.filter((c) => c.tag === "忘删").map((c) => c.oid).sort();
    ok(
      JSON.stringify(extras) === JSON.stringify(["GD20241125098", "GD20241125099"]),
      "多录的标题用的是台账编号（098 / 099），不是电话",
      extras
    );

    const dup = cards.find((c) => c.tag === "重复记录");
    ok(dup && dup.oid === "GD20241126005", "005 判成重复记录", dup && dup.oid);
  }

  // ============================================================ 5. 字段映射交互
  console.log("\n[5] 字段映射：勾选框 / 键按钮 / 改一列立刻重算");
  {
    await ev(p, `${panelBtn("调整")}.click()`);
    await sleep(200);
    ok(await ev(p, `${ROOT}.querySelector('.pairbox').classList.contains('open')`), "点「调整」展开映射面板");

    const rows = await ev(p, `(() => {
      const r = ${ROOT};
      return [...r.querySelectorAll('.plist .pr')].map(row => {
        // 下拉里 value="" 的那项是占位文字（「页面列…」「台账列…」），
        // 必须看 value 才知道这一行到底配上没有，不能拿显示文字判断。
        const sels = [...row.querySelectorAll('select')].map(s => ({
          v: s.value,
          t: s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent : '',
        }));
        const ck = row.querySelector('input.ck');
        const kb = row.querySelector('.keybtn');
        return {
          sys: sels[0].v === '' ? '' : sels[0].t,
          led: sels[1].v === '' ? '' : sels[1].t,
          checked: ck.checked,
          disabled: ck.disabled,
          key: kb.classList.contains('on'),
        };
      });
    })()`);

    const paired = rows.filter((r) => r.led);
    ok(rows.length === 6, "页面 6 列都列出来（含对不上的「操作」，留给用户自己选）", rows.map((r) => `${r.sys}↔${r.led || "(空)"}`));
    ok(paired.length === 5, "其中 5 列自动配上了台账", rows.map((r) => `${r.sys}↔${r.led || "(空)"}`));
    ok(rows.filter((r) => r.key).length === 1, "只有一列是匹配键", rows.filter((r) => r.key));
    ok(
      rows.some((r) => r.sys === "工单编号" && r.led === "工单编号"),
      "键：工单编号↔工单编号",
      rows.map((r) => `${r.sys}↔${r.led}`)
    );
    ok(
      rows.some((r) => r.sys === "来电号码" && r.led === "来电号码"),
      "来电号码↔来电号码（表头同名）",
      rows.map((r) => `${r.sys}↔${r.led}`)
    );
    ok(
      rows.some((r) => r.sys === "承办单位" && r.led === "承办人"),
      "承办单位↔承办人（叫法不同也能对上）",
      rows.map((r) => `${r.sys}↔${r.led}`)
    );
    ok(
      rows.some((r) => r.sys === "办理状态" && r.led === "状态"),
      "办理状态↔状态（同义列名）",
      rows.map((r) => `${r.sys}↔${r.led}`)
    );
    const cmpCount = rows.filter((r) => !r.key && r.checked && r.led).length;
    ok(cmpCount === 4, "默认核对 4 项内容", cmpCount);
    ok(rows.every((r) => r.key || !r.disabled), "非键列的勾选框都可操作", rows);
    const orphanBefore = await ev(p, `${ROOT}.querySelectorAll('.rules .rule').length`);
    ok(orphanBefore > 0, "台账单边列进入规则助手", orphanBefore);
    const ignored = await ev(p, `(() => {
      const r = ${ROOT};
      const box = r.querySelector('.rules .rule');
      if (!box) return { ok: false };
      const name = (box.querySelector('.rname') || {}).textContent || '';
      const btn = [...box.querySelectorAll('button')].find(b => b.textContent === '忽略此列');
      if (!btn) return { ok: false, name };
      btn.click();
      return { ok: true, name };
    })()`);
    await sleep(400);
    const orphanAfter = await ev(p, `${ROOT}.querySelectorAll('.rules .rule').length`);
    ok(ignored && ignored.ok && orphanAfter === orphanBefore - 1, "用户确认忽略后单边列移出待处理", { ignored, orphanBefore, orphanAfter });

    // 比对行是一句话，位置会随表单行数变，按内容找而不是按下标取
    const rowTexts = await ev(p, panelAll(".row .v"));
    const cmpLine = rowTexts.find((t) => t.includes("↔")) || "";
    ok(
      /核对\s*4\s*列/.test(cmpLine) && /承办单位↔承办人/.test(cmpLine),
      "面板上一句话能看懂「按什么匹配、比哪几列」",
      cmpLine
    );

    // 取消勾选「办理状态」→ 那条状态差异应该消失
    const toggled = await ev(p, `(() => {
      const r = ${ROOT};
      const row = [...r.querySelectorAll('.plist .pr')].find(n => {
        const s = n.querySelectorAll('select')[0];
        return s && s.options[s.selectedIndex] && s.options[s.selectedIndex].textContent === '办理状态';
      });
      if (!row) return { err: '没找到办理状态那一行' };
      const ck = row.querySelector('input.ck');
      ck.checked = false;
      ck.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true };
    })()`);
    ok(toggled && !toggled.err, "取消勾选「办理状态」", toggled);
    await sleep(600);

    const after = await ev(p, STATS);
    ok(after && after.stats.fieldError === 1, "重算后字段错误从 2 变成 1", after && after.stats.fieldError);
    ok(after && after.stats.same === 8, "被判为一致的多了 1 条", after && after.stats.same);
    ok(
      after && after.types.filter((t) => t === "field_error").length === 1,
      "只剩 006 那条字段错误",
      after && after.types
    );

    // 勾回来
    await ev(p, `(() => {
      const r = ${ROOT};
      const row = [...r.querySelectorAll('.plist .pr')].find(n => {
        const s = n.querySelectorAll('select')[0];
        return s && s.options[s.selectedIndex] && s.options[s.selectedIndex].textContent === '办理状态';
      });
      const ck = row.querySelector('input.ck');
      ck.checked = true;
      ck.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(600);
    const back = await ev(p, STATS);
    ok(back && back.stats.fieldError === 2, "勾回来又变回 2 条（改映射立即生效，不用重采）", back && back.stats.fieldError);
  }

  // ============================================================ 6. 保存映射
  console.log("\n[6] 字段映射保存到本地存储");
  {
    await ev(p, `${panelBtn("保存")}.click()`);
    await sleep(400);
    const saved = await ev(p, `(() => {
      const raw = sessionStorage.getItem("__stub_storage__") || "{}";
      const all = JSON.parse(raw);
      const maps = all.field_mappings || {};
      const keys = Object.keys(maps);
      return {
        count: keys.length,
        key: keys[0] || "",
        fields: keys.length ? maps[keys[0]].fields.length : 0,
        hasSysName: keys.length ? typeof maps[keys[0]].fields[0].sysName : "",
        hasCi: keys.length ? ("ledCi" in maps[keys[0]].fields[0] && maps[keys[0]].fields[0].ledCi > -1) : false,
        keyUsesName: keys.length ? !/\d/.test(String(maps[keys[0]].fields[0].ledCi || "")) : false,
        rules: keys.length ? (maps[keys[0]].rules || []).length : 0,
      };
    })()`);
    ok(saved.count === 1, "存下 1 份映射", saved.count);
    ok(/^v2::/.test(saved.key), "映射指纹带版本号（以后改格式不会串）", saved.key);
    ok(saved.fields === 6, "页面 6 列都存下来了（含没配对的那列，下次打开还在）", saved.fields);
    ok(saved.rules === 1, "用户确认的单边列规则随映射保存", saved.rules);
    // 存的必须是列名。存列号的话，台账插一列之后会安静地比错列。
    const byName = await ev(p, `(() => {
      const all = JSON.parse(sessionStorage.getItem("__stub_storage__") || "{}");
      const m = all.field_mappings[Object.keys(all.field_mappings)[0]];
      return { sample: m.fields[0], allNames: m.fields.map(f => f.sysName + "|" + f.ledName) };
    })()`);
    ok(byName.sample.sysName && byName.sample.ledName, "存的是列名，不是列号", byName.allNames);
  }

  // ============================================================ 7. 换工作表
  console.log("\n[7] 同一个文件里换工作表");
  {
    const before = await ev(p, panelAll(".row .v"));
    await ev(p, `(() => {
      const s = ${ROOT}.querySelector('.pairbox select.sheet');
      s.value = '合并示例';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(900);
    const mid = await ev(p, panelAll(".row .v"));
    ok(/3 条/.test(mid[0] || ""), "换成「合并示例」后读到 3 条", mid[0]);
    ok(mid[0] !== before[0], "台账行随之刷新", [before[0], mid[0]]);

    // 切回来
    await ev(p, `(() => {
      const s = ${ROOT}.querySelector('.pairbox select.sheet');
      s.value = '工单台账';
      s.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(1200);
    const after = await ev(p, panelAll(".row .v"));
    ok(new RegExp(`${EXPECT.ledgerCount} 条`).test(after[0] || ""), "切回「工单台账」回到 12 条", after[0]);
    const res = await ev(p, STATS);
    ok(res && res.stats.fieldError === 2, "切回来之后重新算过，字段错误仍是 2", res && res.stats.fieldError);
  }

  // ============================================================ 8. 导出报告
  console.log("\n[8] 导出核对报告（真落盘，再用 python 读回来）");
  {
    await realClick(p, panelBtn("导出报告"));
    let file = null;
    for (let i = 0; i < 60; i++) {
      await sleep(250);
      file = newestReport(OUT);
      if (file && file.size > 0) break;
    }
    ok(!!file, "下载目录里出现了报告文件", file && file.name);
    ok(!!file && file.size > 3000, "报告不是空壳", file && file.size);

    const names = file ? sheetNamesOf(file.file) : null;
    ok(!!names, "python 能打开这份 xlsx");
    if (names) {
      ok(names[0] === "汇总", "第一张是「汇总」", names);
      for (const want of ["字段错误", "漏录-该补录", "多录-该删除", "重复记录", "需人工复核", "字段映射"]) {
        ok(names.includes(want), `有「${want}」分表`, names);
      }
    }
  }

  // ============================================================ 9. 刷新后映射复用
  console.log("\n[9] 刷新页面 → 保存的映射自动套用");
  {
    await p.send("Page.reload", { ignoreCache: false });
    await sleep(800);
    for (let i = 0; i < 40; i++) {
      if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break;
      await sleep(150);
    }
    await injectAll(p);
    await ev(p, "window.__GONGDAN_ASSIST.start()");
    await sleep(600);

    const maps = await ev(p, `Object.keys(window.__GONGDAN_ASSIST._state.savedMaps || {})`);
    ok(maps.length === 1, "刷新后从本地存储读回了映射", maps);

    await loadLedger(p);
    await sleep(700);
    const m = await ev(p, `(() => {
      const st = window.__GONGDAN_ASSIST._state;
      if (!st.mapping) return null;
      return {
        cmp: window.__GD.mapping.compareFields(st.mapping).map(f => f.sysName + "↔" + f.ledName),
        keys: window.__GD.mapping.keyFields(st.mapping).map(f => f.sysName),
      };
    })()`);
    ok(m && m.cmp.length === 4, "重新选台账后，保存的 4 个比对项自动套用", m && m.cmp);
    ok(m && m.keys.length === 1 && m.keys[0] === "工单编号", "匹配键也对", m && m.keys);
  }

  console.log(`\n结果：${pass} 项通过，${fail} 项失败\n`);
  p.close();
  browser.close();
  // 不用 process.exit：输出重定向到文件时 stdout 是异步的，强制退出会把
  // 还没写完的日志整段丢掉（表现是"跑了但一个字都没打出来"）。
  process.exitCode = fail ? 1 : 0;
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exitCode = 1;
});

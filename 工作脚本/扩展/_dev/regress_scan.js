/**
 * regress_scan.js —— 采集层回归对照
 *
 * 新增探测器最大的风险不是"新页面读不出来"，而是"原来能读的页面读歪了"。
 * 所以这里做双向对照：同一批页面，分别用 git HEAD 里的旧源码和当前工作区源码跑，
 * 逐页比较 readPage() 的关键结果（探测器类型、条数、列名、对齐键、前 3 个编号）。
 *
 * 用法：
 *   node regress_scan.js head   → 输出 _dev/regress_head.json
 *   node regress_scan.js work   → 输出 _dev/regress_work.json
 *   node regress_scan.js diff   → 比较两次结果
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");
const { CDP } = require("./cdp");

const PORT = Number(process.env.E2E_PORT || 9251);
const BASE = "http://127.0.0.1:8765";
const EXT = path.resolve(__dirname, "..");
const OUT = (mode) => path.join(__dirname, `regress_${mode}.json`);

const PAGES = [
  "mock-gongdan.html",
  "mock-inventory.html",
  "mock-props.html",
  "mock-vertical-horizontal.html",
  "mock-cards.html",
  "mock-kv.html",
  "mock-split-tables.html",
  "mock-edit-table.html",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sourceFiles() {
  const bg = fs.readFileSync(path.join(EXT, "src", "background.js"), "utf8");
  const m = bg.match(/const FILES\s*=\s*\[(.*?)\];/s);
  const all = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  return all.filter((f) => !/page\/(ui|main)\.js$/.test(f));
}

/** 读源码：head 用 git 里的版本，work 用工作区 */
function readSource(rel, mode) {
  if (mode === "work") return fs.readFileSync(path.join(EXT, rel), "utf8");
  try {
    return execSync(`git show HEAD:工作脚本/扩展/${rel}`, {
      cwd: path.resolve(EXT, "..", ".."),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (e) {
    return null; // HEAD 里没有这个文件（新增模块），跳过
  }
}

async function openPage(url) {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  const t = await res.json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  return p;
}

async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) return { __error: r.exceptionDetails.text };
  return r.result.value;
}

(async () => {
  const mode = process.argv[2] || "work";
  if (mode === "diff") {
    // 这几个是"改造前就能读"的页面：它们的结果必须一字不差。
    // 新增的 fixture 本来就会变（旧版读不出来），不算回归。
    const LEGACY = ["mock-gongdan.html", "mock-inventory.html", "mock-props.html", "mock-vertical-horizontal.html"];
    const all = process.argv.includes("--all");
    const a = JSON.parse(fs.readFileSync(OUT("head"), "utf8"));
    const b = JSON.parse(fs.readFileSync(OUT("work"), "utf8"));
    let same = 0;
    let diff = 0;
    let changed = 0;
    for (const page of Object.keys(a)) {
      const x = JSON.stringify(a[page]);
      const y = JSON.stringify(b[page]);
      const legacy = LEGACY.includes(page);
      if (x === y) {
        same++;
        console.log(`  = ${page}`);
      } else if (legacy || all) {
        diff++;
        console.log(`  ≠ ${page}\n      旧: ${x}\n      新: ${y}`);
      } else {
        changed++;
        console.log(`  + ${page}（新增能力：旧版读不出来，新版能读）`);
      }
    }
    console.log(`\n老页面一致 ${same} 页，老页面回归 ${diff} 页，新增能力 ${changed} 页`);
    process.exit(diff ? 1 : 0);
    return;
  }

  const files = sourceFiles();
  const out = {};
  for (const page of PAGES) {
    const p = await openPage(`${BASE}/${page}`);
    try {
      for (const rel of files) {
        const code = readSource(rel, mode);
        if (!code) continue;
        await p.send("Runtime.evaluate", { expression: code, sourceURL: rel });
      }
      await sleep(200);
      const r = await ev(
        p,
        `(() => {
           try {
             if (!window.__GD || !window.__GD.scan) return {__load: false};
             const r = window.__GD.scan.readPage();
             return {
               ok: r.ok,
               kind: r.info.kind,
               n: r.orders.length,
               cols: Object.keys(r.info.headerTexts || {}).slice(0, 8),
               key: r.info.keyColumnName || null,
               ids: r.orders.slice(0, 3).map(o => (o.cells ? o.cells[0] : o.orderId))
             };
           } catch (e) {
             return {__err: String((e && e.stack) || e).slice(0, 300)};
           }
         })()`
      );
      out[page] = r;
      console.log(`  ${page} → ${JSON.stringify(r)}`);
    } finally {
      p.close();
    }
  }
  fs.writeFileSync(OUT(mode), JSON.stringify(out, null, 2), "utf8");
  console.log(`\n已写入 ${OUT(mode)}`);
})().catch((e) => {
  console.error("REGRESS_FAIL " + (e && e.message));
  process.exit(1);
});

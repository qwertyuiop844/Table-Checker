/**
 * reconcile_test.js —— 检验 JS 核对引擎与 Python 版得出同一份差异清单
 *
 * 用法（在工作脚本目录下）：
 *     node 扩展/_dev/reconcile_test.js
 *
 * 输入：expected_reconcile.json（Python 侧的系统工单 + 差异结果）
 *       生成产物/示例数据/台账_模拟.xlsx（两边读同一份台账）
 */

"use strict";

const fs = require("fs");
const path = require("path");

require("../src/core/normalize.js");
const xlsx = require("../src/core/xlsx.js");
const ledger = require("../src/core/ledger.js");
const recon = require("../src/core/reconcile.js");

const HERE = __dirname;
const ROOT = path.resolve(HERE, "..", "..", "..");
const LEDGER = path.join(ROOT, "生成产物", "示例数据", "台账_模拟.xlsx");

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

let pass = 0;
const fails = [];
function eq(label, actual, want) {
  if (actual === want) pass++;
  else fails.push({ label, actual, want });
}
function near(label, actual, want, tol = 0.005) {
  if (typeof actual === "number" && Math.abs(actual - want) <= tol) pass++;
  else fails.push({ label, actual, want });
}

(async () => {
  const expected = JSON.parse(fs.readFileSync(path.join(HERE, "expected_reconcile.json"), "utf8"));

  const raw = fs.readFileSync(LEDGER);
  const wb = await xlsx.read(toArrayBuffer(raw));
  const parsed = ledger.parseRows(wb.sheets[0].rows, { source: "ledger" });

  console.log(`台账解析：${parsed.orders.length} 条，表头在第 ${parsed.headerIndex + 1} 行`);
  if (parsed.warnings.length) for (const w of parsed.warnings) console.log(`  ! ${w}`);

  const result = recon.reconcile(expected.system_orders, parsed.orders, {
    ledgerPath: LEDGER,
    ledgerSheet: wb.sheets[0].name,
  });

  // ---- 统计对齐 ----
  for (const [k, v] of Object.entries(expected.stats)) {
    eq(`stats.${k}`, result.stats[k], v);
  }

  // ---- 差异逐条对齐 ----
  eq("差异条数", result.diffs.length, expected.diffs.length);
  const n = Math.min(result.diffs.length, expected.diffs.length);
  for (let i = 0; i < n; i++) {
    const a = result.diffs[i];
    const b = expected.diffs[i];
    eq(`diff[${i}].kind`, a.kind, b.kind);
    eq(`diff[${i}].orderId`, a.orderId, b.orderId);
    eq(`diff[${i}].message`, a.message, b.message);
    eq(`diff[${i}].suggestion`, a.suggestion, b.suggestion);
    near(`diff[${i}].confidence`, a.confidence, b.confidence);
  }

  // ---- 输出 ----
  console.log(`\nJS 侧：系统 ${result.stats.systemCount} · 台账 ${result.stats.ledgerCount} `
    + `· 匹配 ${result.stats.matchedCount} · 漏录 ${result.stats.missingInLedger} `
    + `· 忘删 ${result.stats.missingInSystem} · 忘标注 ${result.stats.fieldMismatch}`);
  for (const d of result.diffs) console.log(`  [${d.kind}] ${d.orderId}: ${d.message.slice(0, 50)}`);

  const total = pass + fails.length;
  console.log("");
  if (!fails.length) {
    console.log(`✓ 与 Python 版完全一致：${total} 项全部通过`);
    process.exit(0);
  }
  console.log(`✗ ${fails.length} / ${total} 项不一致`);
  for (const f of fails.slice(0, 20)) {
    console.log(`  ${f.label}`);
    console.log(`      JS     = ${JSON.stringify(f.actual)}`);
    console.log(`      Python = ${JSON.stringify(f.want)}`);
  }
  process.exit(1);
})().catch((e) => {
  console.error("运行失败：", e && e.stack ? e.stack : e);
  process.exit(1);
});

/**
 * report_test.js —— 生成一份真实的 .xlsx 报告，供 openpyxl 校验
 *
 * 用法（在工作脚本目录下）：
 *     node 扩展/_dev/report_test.js
 * 输出：
 *     扩展/_dev/out/report.xlsx
 */

"use strict";

const fs = require("fs");
const path = require("path");

require("../src/core/normalize.js");
const xlsx = require("../src/core/xlsx.js");
const ledger = require("../src/core/ledger.js");
const recon = require("../src/core/reconcile.js");
const diagnose = require("../src/core/diagnose.js");
const report = require("../src/core/report.js");

const HERE = __dirname;
const ROOT = path.resolve(HERE, "..", "..", "..");
const LEDGER = path.join(ROOT, "生成产物", "示例数据", "台账_模拟.xlsx");
const OUT_DIR = path.join(HERE, "out");
const OUT = path.join(OUT_DIR, "report.xlsx");

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

(async () => {
  const expected = JSON.parse(fs.readFileSync(path.join(HERE, "expected_reconcile.json"), "utf8"));
  const raw = fs.readFileSync(LEDGER);
  const wb = await xlsx.read(toArrayBuffer(raw));
  const parsed = ledger.parseRows(wb.sheets[0].rows, { source: "ledger" });

  const result = recon.reconcile(expected.system_orders, parsed.orders, {
    ledgerPath: "台账_模拟.xlsx",
    ledgerSheet: wb.sheets[0].name,
  });

  result.aiDiagnosis = diagnose.diagnose(result, {
    session: new Map(result.systemOrders.map((o) => [o.orderId, o])),
    systemMeta: [],
    warnings: result.warnings,
    rounds: 1,
    finalized: true,
  });

  const bytes = await report.buildBytes(result, { ledgerName: "台账_模拟.xlsx" });

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(OUT, Buffer.from(bytes));

  const sheets = report.buildSheets(result, { ledgerName: "台账_模拟.xlsx" });
  console.log(`已生成 ${OUT}`);
  console.log(`  ${(bytes.length / 1024).toFixed(1)} KB，${sheets.length} 张表：${sheets.map((s) => s.name).join(" / ")}`);
  for (const s of sheets) console.log(`    ${s.name}: ${s.rows.length} 行 × ${s.rows[0] ? s.rows[0].length : 0} 列`);
})().catch((e) => {
  console.error("生成失败：", e && e.stack ? e.stack : e);
  process.exit(1);
});

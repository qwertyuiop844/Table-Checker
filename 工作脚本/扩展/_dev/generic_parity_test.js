/**
 * generic_parity_test.js —— 通用比对模式跑 12345 工单表，结果必须跟老模式一模一样
 *
 * 为什么要有这个测试：
 *   为了"什么表都能比"，核对引擎换成了"按配上的列逐列比"。
 *   换引擎最怕的是：新表能用了，老场景反而变了——同一份台账，昨天 3 处差异，
 *   今天 2 处，用户就再也不敢信了。
 *
 * 做法：
 *   同一批数据跑两遍——一遍不传列配对（老的四类字段），一遍自动配列（通用模式），
 *   逐条比 kind / 单号 / 系统值 / 台账值。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");

require("../src/core/normalize.js");
require("../src/core/ledger.js");
require("../src/core/columns.js");
const xlsx = require("../src/core/xlsx.js");
const ledger = require("../src/core/ledger.js");
const cols = require("../src/core/columns.js");
const recon = require("../src/core/reconcile.js");

const HERE = __dirname;
const ROOT = path.resolve(HERE, "..", "..", "..");
const LEDGER = path.join(ROOT, "生成产物", "示例数据", "台账_模拟.xlsx");

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

const SYS_HEADERS = ["工单号", "来电号码", "诉求内容", "承办单位", "办理状态"];

(async () => {
  const expected = JSON.parse(fs.readFileSync(path.join(HERE, "expected_reconcile.json"), "utf8"));

  const raw = fs.readFileSync(LEDGER);
  const wb = await xlsx.read(toArrayBuffer(raw));
  const led = ledger.parseRows(wb.sheets[0].rows, { source: "ledger" });
  const ledMeta = cols.columnMeta(wb.sheets[0].rows, led.headerIndex);

  // 把 Python 侧的系统工单还原成"页面表格"，走一遍真实的解析路径
  const sysRows = [SYS_HEADERS];
  for (const o of expected.system_orders) {
    sysRows.push([o.orderId, o.phone, o.subject, o.owner, o.status]);
  }
  const sys = ledger.parseRows(sysRows, { source: "system", scanLimit: 5 });
  const sysMeta = cols.columnMeta(sysRows, sys.headerIndex);

  const info = cols.pairColumns(sysMeta, ledMeta, {
    sysKeyCi: sys.keyColumn,
    ledKeyCi: led.keyColumn,
  });

  console.log("自动配上的列：");
  for (const p of info.pairs) console.log(`  ${p.sysName} ↔ ${p.ledName}（${p.how}）`);
  if (info.sysOnly.length) console.log("  页面独有：", info.sysOnly.map((c) => c.name).join("、"));
  if (info.ledOnly.length) console.log("  台账独有：", info.ledOnly.map((c) => c.name).join("、"));

  const legacy = recon.reconcile(expected.system_orders, led.orders, {});
  const generic = recon.reconcile(sys.orders, led.orders, {
    columnPairs: info.pairs,
    columnInfo: { sysOnly: info.sysOnly, ledOnly: info.ledOnly },
  });

  // 老的四个语义列必须都还在比对范围内
  const roles = info.pairs.map((p) => p.role).filter(Boolean).sort();
  assert.deepStrictEqual(
    roles,
    ["owner", "phone", "status", "subject"],
    "四类语义列必须都被认出来并参与比对，实际：" + JSON.stringify(roles)
  );

  assert.strictEqual(generic.stats.matchedCount, legacy.stats.matchedCount, "配对条数应一致");
  assert.strictEqual(generic.stats.missingInLedger, legacy.stats.missingInLedger, "漏录条数应一致");
  assert.strictEqual(generic.stats.missingInSystem, legacy.stats.missingInSystem, "忘删条数应一致");
  assert.strictEqual(generic.stats.fieldMismatch, legacy.stats.fieldMismatch, "忘标注条数应一致");
  assert.strictEqual(generic.diffs.length, legacy.diffs.length, "差异总条数应一致");

  const strip = (d) => d.diffs.map((x) => `${x.kind}|${x.orderId}|${x.message}|${x.suggestion}`);
  const a = strip(legacy);
  const b = strip(generic);
  let same = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) same++;
    else {
      console.log(`\n第 ${i + 1} 条不一致：`);
      console.log("  老模式：", a[i]);
      console.log("  通用模式：", b[i]);
    }
  }

  console.log(`\n${same}/${a.length} 条差异完全一致（含文字）`);
  if (same !== a.length) {
    console.log("✗ 通用模式改变了老场景的结果");
    process.exit(1);
  }
  console.log("✓ 通用比对模式在 12345 工单表上与老模式完全等价");
})().catch((e) => {
  console.error("FAIL:", e && e.message);
  process.exit(1);
});

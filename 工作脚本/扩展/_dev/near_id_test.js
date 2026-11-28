/**
 * near_id_test.js —— 工单号模糊匹配的边界（对应 Python 的两个回归用例）
 *
 * 背景：GD20241126004 和 GD20241126014 只差一位数字，字面相似度 0.92。
 * 它们必须是两张不同的单，否则会把"漏录"误报成 4 条"忘标注"。
 */

"use strict";

const path = require("path");
const assert = require("assert");
const nz = require(path.resolve(__dirname, "../src/core/normalize.js"));
const rc = require(path.resolve(__dirname, "../src/core/reconcile.js"));

const wo = (o) => Object.assign({ phone: "", subject: "", owner: "", status: "", confidence: 1, rowIndex: -1 }, o);

// 1. 只差一位数字 → 不匹配
let r = rc.reconcile(
  [wo({ orderId: "GD20241126004", phone: "13711112222", subject: "路灯损坏需要维修", owner: "赵春梅", status: "已提交" })],
  [wo({ orderId: "GD20241126014", phone: "13522223333", subject: "危房改造申请材料咨询", owner: "沈秀珍", status: "处理中", rowIndex: 14 })]
);
assert.strictEqual(r.stats.matchedCount, 0, "不该被配成一对");
assert.strictEqual(r.stats.missingInLedger, 1, "应报漏录");
assert.strictEqual(r.stats.fieldMismatch, 0, "不能造假差异");
assert.strictEqual(r.stats.missingInSystem, 1, "应报忘删");

// 2. 只差一个形近字符（0/O）→ 仍要认成同一单（归一化阶段就把 O 折成 0）
assert.strictEqual(nz.normalizeOrderId("GD20241126O04"), nz.normalizeOrderId("GD20241126004"));
assert.ok(!nz.idConfusableOnly("GD20241126004", "GD20241126014"), "0/1 不算形近");
r = rc.reconcile(
  [wo({ orderId: "GD20241126O04", phone: "13711112222", subject: "路灯损坏需要维修", owner: "赵春梅", status: "已提交" })],
  [wo({ orderId: "GD20241126004", phone: "13711112222", subject: "路灯损坏需要维修", owner: "赵春梅", status: "已提交", rowIndex: 5 })]
);
assert.strictEqual(r.stats.matchedCount, 1, "形近字符要能对上");
assert.strictEqual(r.stats.missingInLedger, 0);

console.log("✓ 工单号边界用例通过（4 项）");

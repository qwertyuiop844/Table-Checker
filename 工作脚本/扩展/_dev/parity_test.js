/**
 * parity_test.js —— 检验 normalize.js 与 Python 版结论完全一致
 *
 * 用法（在工作脚本目录下）：
 *     node 扩展/_dev/parity_test.js
 *
 * 退出码 0 = 全部一致，1 = 有差异（差异会逐条打印，方便定位）
 */

"use strict";

const fs = require("fs");
const path = require("path");
const norm = require("../src/core/normalize.js");

const expected = JSON.parse(
  fs.readFileSync(path.join(__dirname, "expected.json"), "utf8")
);

let pass = 0;
const failures = [];

function eq(label, actual, want) {
  if (actual === want) {
    pass++;
    return;
  }
  failures.push({ label, actual, want });
}

function near(label, actual, want, tol = 1e-6) {
  if (typeof actual === "number" && Math.abs(actual - want) <= tol) {
    pass++;
    return;
  }
  failures.push({ label, actual, want });
}

// 工单号
for (const [input, want] of Object.entries(expected.order_ids)) {
  eq(`order_id(${JSON.stringify(input)})`, norm.normalizeOrderId(input), want);
}

// 电话
for (const [input, want] of Object.entries(expected.phones)) {
  eq(`phone(${JSON.stringify(input)})`, norm.normalizePhone(input), want);
}

// 状态
for (const [input, want] of Object.entries(expected.statuses)) {
  eq(`status(${JSON.stringify(input)})`, norm.canonicalStatus(input), want);
}

// 文本
for (const [input, want] of Object.entries(expected.texts)) {
  eq(`text(${JSON.stringify(input)})`, norm.normalizeText(input), want);
}

// 负责人
for (const [input, want] of Object.entries(expected.owners)) {
  eq(`owner(${JSON.stringify(input)})`, norm.normalizeOwner(input), want);
}

// 相似度
for (const c of expected.similarity) {
  near(
    `similarity(${JSON.stringify(c.a)}, ${JSON.stringify(c.b)})`,
    norm.similarity(c.a, c.b),
    c.score
  );
}

// 工单号相似度
for (const c of expected.id_similarity) {
  near(
    `id_similarity(${JSON.stringify(c.a)}, ${JSON.stringify(c.b)})`,
    norm.idSimilarity(c.a, c.b),
    c.score
  );
}

// 状态等价
for (const c of expected.status_equiv) {
  eq(
    `status_equiv(${JSON.stringify(c.a)}, ${JSON.stringify(c.b)})`,
    norm.statusEquivalent(c.a, c.b),
    c.same
  );
}

// 表头别名
for (const c of expected.alias) {
  eq(
    `alias(${JSON.stringify(c.text)} → ${JSON.stringify(c.hit)})`,
    norm.matchAlias(c.text, c.aliases),
    c.hit
  );
}

// ---------------------------------------------------------------- 输出
const total = pass + failures.length;
if (failures.length === 0) {
  console.log(`✓ 与 Python 版完全一致：${total} 项全部通过`);
  process.exit(0);
}

console.log(`✗ ${failures.length} / ${total} 项与 Python 版不一致\n`);
for (const f of failures.slice(0, 30)) {
  console.log(`  ${f.label}`);
  console.log(`      JS     = ${JSON.stringify(f.actual)}`);
  console.log(`      Python = ${JSON.stringify(f.want)}`);
}
if (failures.length > 30) console.log(`  …还有 ${failures.length - 30} 项`);
process.exit(1);

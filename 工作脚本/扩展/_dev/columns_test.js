/**
 * columns_test.js —— 通用列配对与逐列比对的单测
 *
 * 这个文件回答一个问题：**换一张和"工单"毫无关系的表，它还比不比得动？**
 * 覆盖四件事：
 *   1. 表头归一化（全角、括号备注、空格）
 *   2. 值类型推断（数字/日期/电话/编码/短文本/长文本）
 *   3. 值的相等判定（1,200 = 1200；2026-11-28 = 2026/11/28；1200 ≠ 1201）
 *   4. 两边的列怎么配起来，以及配不上时不许硬凑
 */

"use strict";

const assert = require("assert");
const path = require("path");

require(path.resolve(__dirname, "../src/core/normalize.js"));
require(path.resolve(__dirname, "../src/core/ledger.js"));
const cols = require(path.resolve(__dirname, "../src/core/columns.js"));
const recon = require(path.resolve(__dirname, "../src/core/reconcile.js"));

let pass = 0;
const fails = [];
function ok(label, cond) {
  if (cond) pass++;
  else fails.push(label);
}
function eq(label, a, b) {
  if (a === b) pass++;
  else fails.push(`${label}（实际 ${JSON.stringify(a)}，期望 ${JSON.stringify(b)}）`);
}

// ---------------------------------------------------------------- 1. 表头
eq("全角转半角", cols.normHeader("ＰＨＯＮＥ"), "phone");
eq("去括号备注", cols.normHeader("金额（元）"), "金额");
eq("去空格标点", cols.normHeader(" 客户 名称 "), "客户名称");
eq("括号在中间", cols.normHeader("单价(含税)/元"), "单价元");

// ---------------------------------------------------------------- 2. 类型
eq("数字列", cols.inferType(["1,200", "980.50", "¥300"]), "number");
eq("日期列", cols.inferType(["2026-11-28", "2026/11/29", "2026年11月30日"]), "date");
eq("电话列", cols.inferType(["13800001111", "13900002222"]), "phone");
eq("带前导零的编号不当数字", cols.inferType(["001", "002", "003"]), "code");
eq("短文本", cols.inferType(["生产部", "财务部"]), "short");
eq("长文本", cols.inferType([
  "村口路灯损坏已经三天了，晚上看不见路，请求尽快维修",
  "道路排水沟堵塞，下雨天积水严重，影响出行",
]), "long");

// ------------------------------------------------------------ 3. 值相等
const eqv = (a, b, t) => cols.compareValues(a, b, t).equal;

ok("1,200 = 1200", eqv("1,200", "1200", "number"));
ok("¥1200 = 1200", eqv("¥1200", "1200", "number"));
ok("1200.00 = 1200", eqv("1200.00", "1200", "number"));
ok("1200 ≠ 1250", !eqv("1200", "1250", "number"));
ok("日期格式不同算相等", eqv("2026-11-28", "2026/11/28", "date"));
ok("中文日期算相等", eqv("2026年11月28日", "2026-11-28", "date"));
ok("差一天算不等", !eqv("2026-11-28", "2026-11-29", "date"));
ok("电话差一位算不等", !eqv("13800001111", "13800001112", "phone"));
ok("编码 001 ≠ 1", !eqv("001", "1", "code"));
ok("办理中 = 处理中", eqv("办理中", "处理中", "short"));
ok("生产部 ≠ 生产一部", !eqv("生产部", "生产一部", "short"));
ok("空值不算相等", !eqv("", "1200", "number"));

// ---------------------------------------------------------- 4. 列配对
// 场景：左边是系统页面，右边是用户台账，列名不完全一样
const sysRows = [
  ["物品编号", "物品名称", "数量", "单价", "保管人", "存放位置"],
  ["WZ0001", "打印纸", "120", "23.50", "张三", "一号库"],
  ["WZ0002", "墨盒", "8", "268.00", "李四", "二号库"],
  ["WZ0003", "订书机", "15", "12.00", "张三", "一号库"],
  ["WZ0004", "文件柜", "3", "860.00", "王五", "三号库"],
];
const ledRows = [
  ["2026 年办公用品台账"],          // 标题行
  ["制表：后勤科"],                 // 说明行
  ["资产编码", "名称", "库存数量", "单价（元）", "负责人", "备注"],
  ["WZ0001", "打印纸", "120", "23.5", "张三", ""],
  ["WZ0002", "墨盒", "8", "268", "李四", "缺货待补"],
  ["WZ0003", "订书机", "15", "12", "张三", ""],
  ["WZ0005", "碎纸机", "2", "399", "赵六", ""],   // 台账多一条 → 忘删
];

const sysMeta = cols.columnMeta(sysRows, 0);
const ledMeta = cols.columnMeta(ledRows, 2);
const info = cols.pairColumns(sysMeta, ledMeta, { sysKeyCi: 0, ledKeyCi: 0 });

console.log("配上的列：");
for (const p of info.pairs) console.log(`  ${p.sysName} ↔ ${p.ledName}（${p.how} / ${p.type}）`);
if (info.sysOnly.length) console.log("  页面独有：", info.sysOnly.map((c) => c.name).join("、"));
if (info.ledOnly.length) console.log("  台账独有：", info.ledOnly.map((c) => c.name).join("、"));

const pairOf = (sysName) => info.pairs.find((p) => p.sysName === sysName);
ok("物品名称 ↔ 名称（表头相近或同义）", Boolean(pairOf("物品名称")));
ok("数量 ↔ 库存数量 能配上", Boolean(pairOf("数量")));
ok("单价 ↔ 单价（元）能配上", Boolean(pairOf("单价")));
ok("保管人 ↔ 负责人能配上", Boolean(pairOf("保管人")));
ok("台账的「备注」没有对应列，不硬凑", !pairOf("备注"));
eq("台账独有列数", info.ledOnly.length, 1);

// 列名完全不同、但值一样 → 按内容推断
// （刻意用「字段A / 字段B」这种毫无线索的名字：只靠内容判断，才说明推断真的生效）
const s2 = [["字段A"], ["13800001111"], ["13900002222"], ["13700003333"]];
const l2 = [["字段B"], ["13800001111"], ["13900002222"], ["13700003333"]];
const info2 = cols.pairColumns(cols.columnMeta(s2, 0), cols.columnMeta(l2, 0), {});
eq("按内容推断配上的列数", info2.pairs.length, 1);
eq("推断依据", info2.pairs[0] && info2.pairs[0].how, "按内容推断");

// 完全对不上 → 一列都不配（宁可什么都不比，也不瞎配）
const s3 = [["编号"], ["A1"], ["A2"]];
const l3 = [["资产"], ["B7"], ["B8"]];
eq("对不上就不配", cols.pairColumns(cols.columnMeta(s3, 0), cols.columnMeta(l3, 0), {}).pairs.length, 0);

// ------------------------------------------------- 5. 通用核对（真的跑一遍）
const sysOrders = info.pairs.length ? null : null;
const parsedSys = require(path.resolve(__dirname, "../src/core/ledger.js")).parseRows(sysRows, { source: "system" });
const parsedLed = require(path.resolve(__dirname, "../src/core/ledger.js")).parseRows(ledRows, { source: "ledger" });

// 改两处制造差异：数量不一致 + 保管人不一致
parsedSys.orders[1].cells[2] = "10";     // 墨盒：系统 10，台账 8
parsedSys.orders[2].cells[4] = "李四";   // 订书机：系统李四，台账张三

const r = recon.reconcile(parsedSys.orders, parsedLed.orders, {
  columnPairs: info.pairs,
  columnInfo: { sysOnly: info.sysOnly, ledOnly: info.ledOnly },
  systemHeaders: sysMeta.map((c) => ({ ci: c.ci, name: c.name })),
  ledgerHeaders: ledMeta.map((c) => ({ ci: c.ci, name: c.name })),
  deferMissingInSystem: false,
});

console.log("\n核对结果：");
for (const d of r.diffs) console.log(`  [${d.kind}] ${d.message}`);

eq("系统记录数", r.stats.systemCount, 4);
eq("台账记录数", r.stats.ledgerCount, 4);
eq("配对条数", r.stats.matchedCount, 3);
eq("漏录 1 条（系统有 WZ0004）", r.stats.missingInLedger, 1);
eq("忘删 1 条（台账有 WZ0005）", r.stats.missingInSystem, 1);
eq("忘标注 2 条（数量、保管人）", r.stats.fieldMismatch, 2);
eq("参与比对列数", r.stats.comparedColumns, info.pairs.length);

const msgs = r.diffs.map((d) => d.message).join("\n");
ok("差异里写的是「数量」而不是「状态」", /「数量」不一致/.test(msgs));
ok("差异里写的是「保管人」", /「保管人」不一致/.test(msgs));
ok("1,200 与 1200 这种格式差异不误报", !/单价/.test(msgs));

// 数字列的差异应当算"可信"，不该掉进"疑似"
const numDiff = r.diffs.find((d) => /数量/.test(d.message));
ok("数字差异置信度高", numDiff && numDiff.confidence >= 0.9);

// ---------------------------------------------------------------- 汇总
console.log("");
const total = pass + fails.length;
if (fails.length) {
  console.log(`✗ ${fails.length}/${total} 项未通过：`);
  for (const f of fails) console.log("   - " + f);
  process.exit(1);
}
console.log(`✓ 通用列配对与比对 ${pass} 项全部通过`);

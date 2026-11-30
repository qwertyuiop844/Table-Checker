/**
 * format_group_test.js —— 数值相同、写法不同的差异怎么报
 *
 * 起因：财务表里 18.50% 与 18.5、3.5600 与 3.56 这种，数值完全一样，
 * 却一条条报成「字段内容错误」，一次核对刷出五十多条，全是噪声。
 *
 * 现在的规矩：
 *   数值相等 → 算一致，不报错；
 *   多处写法不同 → 归并成一条，写清多少处、涉及哪些字段；
 *   只有一处 → 单独说清是哪一格（可能就是忘了保留位数）。
 * 真的数值不同（1494.07亿 vs 1495.07亿）照旧报错。
 */
"use strict";

require("../src/core/normalize.js");
require("../src/core/ledger.js");
require("../src/core/columns.js");
require("../src/core/rules.js");
require("../src/core/diff.js");
const GD = globalThis.__GD;

let pass = 0;
let fail = 0;
function ok(cond, name, detail) {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fail++;
    console.log("  ✗ " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail)));
  }
}

function pair(sysVals, ledVals) {
  const sys = {
    orderId: "A1",
    cells: sysVals,
    origin: { page: 1, region: "主表", detector: "table" },
    confidence: 1,
  };
  const led = {
    rowIndex: 3,
    cells: ledVals,
    display: ledVals.slice(),
    notes: [],
    formulas: [],
  };
  return { sys, led, key: "A1" };
}

function build(sysVals, ledVals, names) {
  const p = pair(sysVals, ledVals);
  const match = {
    pairs: [p],
    duplicates: [],
    suspects: [],
    unmatchedSys: [],
    unmatchedLed: [],
    stats: { sysCount: 1, ledgerCount: 1 },
  };
  const compare = names.map((n, i) => ({
    sysCi: i + 1,
    ledCi: i + 1,
    sysName: n,
    ledName: n,
    type: "number",
  }));
  return GD.diff.build({ match, compare });
}

console.log("\n[1] 多处只是位数不同：归并成一条，不算字段错误");
{
  const r = build(
    ["A1", "18.50%", "3.5600", "12.50%"],
    ["A1", "18.5%", "3.56", "12.5%"],
    ["收益率", "每股收益", "增长率"]
  );
  ok(r.stats.fieldError === 0, "字段错误 0 条（原来会是 3 条）", r.stats);
  ok(r.stats.formatOnly === 3, "写法不同记 3 处", r.stats.formatOnly);
  const fmt = r.diffs.filter((d) => d.type === "format_only");
  ok(fmt.length === 1, "只出一条汇总", fmt.length);
  ok(fmt[0] && fmt[0].formatGroup.count === 3, "汇总里写明 3 处", fmt[0] && fmt[0].formatGroup);
  ok(
    fmt[0] && fmt[0].formatGroup.fields.length === 3,
    "写明涉及 3 个字段",
    fmt[0] && fmt[0].formatGroup.fields
  );
  ok(fmt[0] && /3 处/.test(fmt[0].message), "文案说清是 3 处", fmt[0] && fmt[0].message);
  ok(fmt[0] && fmt[0].needReview === false, "不需要人工复核", fmt[0] && fmt[0].needReview);
}

console.log("\n[2] 只有一处：单独说清是哪一格");
{
  const r = build(["A1", "5.55", "3.02"], ["A1", "5.5500", "3.02"], ["每股收益", "其他"]);
  const fmt = r.diffs.filter((d) => d.type === "format_only");
  ok(fmt.length === 1, "出一条", fmt.length);
  ok(fmt[0] && fmt[0].formatGroup.count === 1, "条数 1", fmt[0] && fmt[0].formatGroup.count);
  ok(fmt[0] && /每股收益/.test(fmt[0].message), "点名字段", fmt[0] && fmt[0].message);
  ok(fmt[0] && /5\.55/.test(fmt[0].message), "写出两边原值", fmt[0] && fmt[0].message);
  ok(fmt[0] && /位数/.test(fmt[0].suggestion || ""), "建议里提醒位数", fmt[0] && fmt[0].suggestion);
}

console.log("\n[3] 数值真的不同：照旧报字段错误");
{
  const r = build(["A1", "1494.07亿"], ["A1", "1495.07亿"], ["净利润"]);
  ok(r.stats.fieldError === 1, "字段错误 1 条", r.stats);
  ok(r.stats.formatOnly === 0, "不算写法不同", r.stats.formatOnly);
  const d = r.diffs.find((x) => x.type === "field_error");
  ok(d && /数值不同/.test(d.ruleNote), "判定写明数值不同", d && d.ruleNote);
}

console.log("\n[4] 编号不能被当成数字抹平");
{
  const R = GD.rules;
  const a = R.compare("0012", "12", "short", {});
  ok(!a.equal, "0012 与 12 不相等", a);
  const b = R.compare("A001", "A01", "code", {});
  ok(!b.equal, "A001 与 A01 不相等", b);
}

console.log("\n[5] 混着来：真错 + 写法不同，两件事分开报");
{
  const r = build(
    ["A1", "18.50%", "7.6800", "9.80%"],
    ["A1", "18.5%", "8.10", "9.8%"],
    ["收益率", "每股收益", "净利率"]
  );
  ok(r.stats.fieldError === 1, "字段错误只算真错那 1 条", r.stats);
  ok(r.stats.formatOnly === 2, "写法不同 2 处", r.stats.formatOnly);
  const fe = r.diffs.filter((d) => d.type === "field_error");
  ok(fe.length === 1 && /每股收益/.test(fe[0].field.name), "真错的是每股收益", fe.map((d) => d.field.name));
}

console.log(`\n结果：${pass} 项通过，${fail} 项失败\n`);
process.exitCode = fail ? 1 : 0;

/**
 * finance_test.js —— 财务指标表（转置 + 分组 + 带单位）
 *
 * 用户实测反馈："这份表连上传都上传不了"。结构是这样的：
 *
 *     科目\年度      2025        2024       2023
 *     成长能力指标                                  ← 只有一格有字的分组标题
 *     归母净利润(元)  1347.78亿   1266.07亿  856.65亿   ← 值带「亿」
 *     归母净利润同比增长率  6.45%  47.79%   -22.83%  ← 值带「%」
 *
 * 三个难点各自独立：
 *   1. 表头是年份（纯数字）—— 老的 isHeaderish 认为"表头里不该全是数字"，直接毙掉；
 *   2. 分组标题行只有一格有字 —— 当数据读会虚增记录数；
 *   3. 值带单位 —— 不换算就跟台账里的完整数字永远对不上。
 *
 * 用法：node finance_test.js
 */

"use strict";

const path = require("path");
const assert = require("assert");
require(path.resolve(__dirname, "../src/core/normalize.js"));
const ledger = require(path.resolve(__dirname, "../src/core/ledger.js"));
const cols = require(path.resolve(__dirname, "../src/core/columns.js"));

let pass = 0;
function ok(name, cond, extra) {
  if (cond) {
    console.log(`  ✓ ${name}`);
    pass++;
  } else {
    console.log(`  ✗ ${name}${extra ? "  → " + extra : ""}`);
    assert.fail(name);
  }
}

// ---------- 一、这张表能不能读进来 ----------
const ROWS = [
  ["科目\\年度", "2025", "2024", "2023", "2022", "2021"],
  ["成长能力指标", "", "", "", "", ""],
  ["归母净利润(元)", "1347.78亿", "1266.07亿", "856.65亿", "1110.08亿", "1016.18亿"],
  ["归母净利润同比增长率", "6.45%", "47.79%", "-22.83%", "9.24%", "-28.99%"],
  ["扣非净利润(万元)", "1437.73亿", "1173.92亿", "862.40亿", "841.63亿", "1017.31亿"],
  ["扣非净利润同比增长率", "22.47%", "36.12%", "2.47%", "-17.27%", "-29.13%"],
  ["营业总收入(元)", "1.05万亿", "1.03万亿", "9137.89亿", "8803.55亿", "1.18万亿"],
  ["营业总收入同比增长率", "2.10%", "12.60%", "3.80%", "-5.92%", "-3.11%"],
  ["每股指标", "", "", "", "", ""],
  ["基本每股收益(元)", "7.68", "7.16", "4.84", "6.36", "5.77"],
  ["每股净资产(元)", "55.25", "50.99", "49.37", "46.97", "44.44"],
  ["每股资本公积金(元)", "5.66", "6.66", "7.39", "7.30", "7.13"],
  ["每股未分配利润(元)", "42.35", "38.08", "34.14", "32.57", "31.15"],
  ["每股经营现金流(元)", "37.52", "21.62", "20.34", "27.84", "5.12"],
  ["盈利能力指标", "", "", "", "", ""],
  ["销售净利率", "15.07%", "14.26%", "11.96%", "9.67%", "10.32%"],
  ["净资产收益率", "14.00%", "13.80%", "9.70%", "10.10%", "13.00%"],
];

console.log("\n【一】能不能读进来");
const r = ledger.parseRows(ROWS, { source: "ledger" });
ok("认出了表头（第 1 行）", r.headerIndex === 0, `实际 headerIndex=${r.headerIndex}`);
ok("表头是年份也认", r.headerTexts && r.headerTexts.byIndex[1] === "2025");
ok("对齐键选了「科目\\年度」", r.keyColumnName === "科目\\年度", `实际 ${r.keyColumnName}`);
ok("读到 13 条（17 行 - 1 表头 - 3 分组）", r.orders.length === 13, `实际 ${r.orders.length}`);
ok(
  "分组小标题没有被当成数据",
  !r.orders.some((o) => ["成长能力指标", "每股指标", "盈利能力指标"].includes(o.orderId)),
  r.orders.map((o) => o.orderId).join(" / ")
);
ok("整行原值都留下来了", r.orders[0].cells.length === 6 && r.orders[0].cells[1] === "1347.78亿");

// ---------- 二、带单位的数能不能比 ----------
console.log("\n【二】带单位的值怎么比");
const cmp = (a, b, t) => cols.compareValues(a, b, t || "number");

ok("1347.78亿 = 134778000000", cmp("1347.78亿", "134778000000").equal);
ok("1347.78亿 = 1347.78亿", cmp("1347.78亿", "1347.78亿").equal);
ok("1347.78亿 ≠ 1347.79亿", !cmp("1347.78亿", "1347.79亿").equal);
ok("1.05万亿 = 1050000000000", cmp("1.05万亿", "1050000000000").equal);
ok("1.05万亿 ≠ 1.05亿", !cmp("1.05万亿", "1.05亿").equal);
ok("1.05万亿元 也能认（单位叠着写）", cmp("1.05万亿元", "1050000000000").equal);
ok("9137.89亿 = 913789000000", cmp("9137.89亿", "913789000000").equal);

ok("6.45% = 6.45%", cmp("6.45%", "6.45%").equal);
ok("6.45% = 0.0645（一边百分比一边小数）", cmp("6.45%", "0.0645").equal);
ok("6.45% ≠ 6.45（不是同一个数）", !cmp("6.45%", "6.45").equal);
ok("-22.83% = -0.2283", cmp("-22.83%", "-0.2283").equal);

ok("7.68 = 7.68", cmp("7.68", "7.68").equal);
ok("7.68 ≠ 7.16", !cmp("7.68", "7.16").equal);
ok("55.25 = 55.250（尾零）", cmp("55.25", "55.250").equal);

// ---------- 三、这张表当"系统侧"再配一次列 ----------
console.log("\n【三】同一张表两边各读一次，列能不能配上");
const meta = cols.columnMeta(ROWS, 0);
const pairs = cols.pairColumns(meta, meta, { sysKeyCi: r.keyColumn, ledKeyCi: r.keyColumn });
ok("配上了 5 列（键列「科目\\年度」本身不参与比）", pairs.pairs.length === 5, `实际 ${pairs.pairs.length}：${pairs.pairs.map((p) => p.sysName + "↔" + p.ledName).join(", ")}`);
ok(
  "对齐键那一列没有被当成待比对列",
  pairs.pairs.every((p) => p.sysCi !== r.keyColumn && p.ledCi !== r.keyColumn)
);
ok(
  "每列都配给了自己（没有交叉错配）",
  pairs.pairs.every((p) => p.sysCi === p.ledCi),
  pairs.pairs.map((p) => `${p.sysCi}→${p.ledCi}`).join(",")
);
ok(
  "年份列被判成数字列",
  meta.filter((m) => m.type === "number").length === 5,
  meta.map((m) => `${m.name}:${m.type}`).join(" ")
);

console.log(`\n✓ 财务指标表 ${pass} 项全部通过`);

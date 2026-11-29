/**
 * period_map_test.js —— 两件事的单测
 *
 * 1. 「同一期间」配对：页面上写 2025-12-31、台账里写 2025，算同一列。
 *    现实里财务/报表页几乎都这么写，靠字面相似永远配不上。
 * 2. 「手动指定」：自动配错了，用户自己点两下就能改对，且优先级最高。
 *
 * 这两条都是"不要把人逼到只能报 bug"的措施，所以边界要卡死：
 * 宁可不配，也不能把 2025 配到 2024 上 —— 那种错会安静地给出错误结论。
 */

"use strict";

const path = require("path");

require(path.resolve(__dirname, "../src/core/normalize.js"));
require(path.resolve(__dirname, "../src/core/ledger.js"));
const cols = require(path.resolve(__dirname, "../src/core/columns.js"));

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

function meta(rows) {
  return cols.columnMeta(rows, 0);
}

function brief(pairs) {
  return pairs.map((p) => `${p.ledName}↔${p.sysName}`).join(", ");
}

// ---------------------------------------------------------------- 1. 期间解析
console.log("\n[1] 表头读成「哪个期间」");

{
  const cases = [
    ["2025", 2025, null],
    ["2025年", 2025, null],
    ["2025-12-31", 2025, 12],
    ["2025/06/30", 2025, 6],
    ["2025年报", 2025, null],
    ["2025年度", 2025, null],
    ["2025Q4", 2025, null],
    ["2025年12月", 2025, 12],
  ];
  for (const [text, year, month] of cases) {
    const p = cols.periodOf(text);
    ok(p && p.year === year && p.month === month, `「${text}」→ ${year} 年 ${month == null ? "（不分月）" : month + " 月"}`, p);
  }

  // 带业务词的列名一律不当期间：否则"按地区分列"的表会被错配到年份列上
  for (const text of ["营业收入2025", "华东2025", "2025年营收", "2025-2026", "编号", "金额"]) {
    ok(cols.periodOf(text) === null, `「${text}」不当期间`);
  }
}

// ---------------------------------------------------------------- 2. 同期间配对
console.log("\n[2] 2025-12-31 配 2025（值故意不同，排除「按内容猜」这条捷径）");

{
  const sys = meta([
    ["科目", "2025-12-31", "2024-12-31", "2023-12-31"],
    ["营业收入", "111", "222", "333"],
    ["净利润", "444", "555", "666"],
  ]);
  const led = meta([
    ["项目", "2025", "2024", "2023"],
    ["营业收入", "999", "888", "777"],
    ["净利润", "666", "555", "444"],
  ]);

  const r = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0 });
  const names = r.pairs.map((p) => `${p.sysName}=${p.ledName}`).sort();
  ok(r.pairs.length === 3, "3 个年份列全配上（原本只能靠内容猜，值不同就一个都配不上）", names);
  ok(names.includes("2023-12-31=2023"), "2023 配 2023");
  ok(names.includes("2024-12-31=2024"), "2024 配 2024");
  ok(names.includes("2025-12-31=2025"), "2025 配 2025");
  ok(
    r.pairs.every((p) => p.how.indexOf("同一期间") === 0),
    "配对理由写的是「同一期间」",
    r.pairs.map((p) => p.how)
  );
}

console.log("\n[3] 不许跨年错配");

{
  const sys = meta([
    ["科目", "2025-12-31"],
    ["营业收入", "111"],
    ["净利润", "444"],
  ]);
  const led = meta([
    ["项目", "2024"],
    ["营业收入", "111"],
    ["净利润", "444"],
  ]);
  const r = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0 });
  ok(r.pairs.length === 0, "2025 的表头不会配到 2024 的列上", brief(r.pairs));
}

console.log("\n[4] 季报：一年四列，只认 12 月那列");

{
  const sys = meta([
    ["科目", "2025-03-31", "2025-06-30", "2025-09-30", "2025-12-31"],
    ["营业收入", "1", "2", "3", "4"],
    ["净利润", "5", "6", "7", "8"],
  ]);
  const led = meta([
    ["项目", "2025"],
    ["营业收入", "4"],
    ["净利润", "8"],
  ]);
  const r = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0 });
  ok(r.pairs.length === 1, "只配 1 列", brief(r.pairs));
  ok(r.pairs[0] && r.pairs[0].sysName === "2025-12-31", "配的是 2025-12-31（年报口径）", brief(r.pairs));
}

console.log("\n[5] 台账自己同一年有两列 → 不知道配哪个，宁可不动");

{
  const sys = meta([
    ["科目", "2025-12-31"],
    ["营业收入", "4"],
    ["净利润", "8"],
  ]);
  const led = meta([
    ["项目", "2025", "2025年报"],
    ["营业收入", "4", "4"],
    ["净利润", "8", "8"],
  ]);
  const r = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0 });
  const yearPairs = r.pairs.filter((p) => /2025/.test(p.ledName));
  ok(yearPairs.length <= 1, "同一年最多配一次，不重复占列", brief(r.pairs));
}

// ---------------------------------------------------------------- 6. 手动指定
console.log("\n[6] 手动指定优先");

{
  const sys = meta([
    ["物料", "数量", "仓位", "备注"],
    ["A", "10", "1-1", "正常"],
    ["B", "20", "1-2", "正常"],
  ]);
  const led = meta([
    ["物料", "库存", "位置", "说明"],
    ["A", "10", "9-9", "正常"],
    ["B", "20", "8-8", "正常"],
  ]);

  const auto = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0 });
  // 自动没认出「仓位 ↔ 说明」这层关系（列名差太远、值又不像），
  // 这正是需要手动的原因：不是它配错了，是它压根没敢配
  ok(!auto.pairs.some((p) => p.sysName === "仓位"), "自动配对没给「仓位」找列", brief(auto.pairs));

  // 用户发现配错了，手动把「仓位」指到「说明」
  const forced = [{ sysCi: 2, ledCi: 3 }];
  const r = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0, forced });
  const pos = r.pairs.find((p) => p.sysName === "仓位");
  ok(pos && pos.ledName === "说明", "手动指定覆盖自动结果", pos && brief([pos]));
  ok(pos && pos.how === "手动指定", "理由标记为「手动指定」，报告里能看出来", pos && pos.how);
  ok(
    r.pairs.filter((p) => p.sysCi === 2 || p.ledCi === 3).length === 1,
    "同一列不会被配两次",
    brief(r.pairs)
  );
}

console.log("\n[7] 手动指定指向不存在的列 / 键列 → 安静忽略，不报错");

{
  const sys = meta([["物料", "数量"], ["A", "1"], ["B", "2"]]);
  const led = meta([["物料", "库存"], ["A", "1"], ["B", "2"]]);
  const r = cols.pairColumns(sys, led, {
    sysKeyCi: 0,
    ledKeyCi: 0,
    forced: [
      { sysCi: 99, ledCi: 1 },
      { sysCi: 0, ledCi: 1 }, // 0 是键列，已被排除
    ],
  });
  ok(Array.isArray(r.pairs), "不抛异常");
  ok(r.pairs.every((p) => p.how !== "手动指定"), "无效的指定不产生配对", brief(r.pairs));
}

console.log(`\n[8] 手动改的列抢了别人已占的列 → 以改的为准，且不自动补位`);

{
  const sys = meta([
    ["物料", "物料名称", "库存数量", "单价"],
    ["A", "纸", "120", "23.5"],
    ["B", "墨", "18", "268"],
  ]);
  const led = meta([
    ["物料", "物料名称", "库存数量", "单价（元）"],
    ["A", "纸", "120", "23.5"],
    ["B", "墨", "18", "268"],
  ]);

  const forced = [
    { sysCi: 1, ledCi: 1, how: "表头相同" }, // 物料名称 ↔ 物料名称（没动过）
    { sysCi: 2, ledCi: 1, how: "手动指定" }, // 用户把「库存数量」也指到「物料名称」
  ];
  const r = cols.pairColumns(sys, led, { sysKeyCi: 0, ledKeyCi: 0, forced });
  const hit = r.pairs.find((p) => p.sysCi === 2);
  ok(hit && hit.ledCi === 1, "用户改的那一列赢", brief(r.pairs));
  ok(!r.pairs.some((p) => p.sysCi === 1), "被抢走列的那一列不会被自动配到别处", brief(r.pairs));
  ok(r.sysOnly.some((s) => s.name === "物料名称"), "它出现在「没参与比对」里，用户看得见", r.sysOnly);
}

console.log(`\n${fail ? "✗" : "✓"} 期间配对与手动调列 ${pass} 项${fail ? `，失败 ${fail} 项` : ""}`);
process.exit(fail ? 1 : 0);

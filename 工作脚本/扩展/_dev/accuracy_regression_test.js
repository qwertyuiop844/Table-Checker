/**
 * accuracy_regression_test.js —— v0.3.4 准确性回归
 *
 * 这些用例不是“多测几个正常样例”，而是把已经找到的会造出假结论的坑钉死：
 *   - 已办理 ≠ 已办结
 *   - 一列都没配上时，不能偷偷退回老四字段比较
 *   - 行序对齐不受两边标题行数影响
 *   - 复合软键不做工单号归一化
 *   - 翻页累积不能吞掉软键/重复编号
 *   - 左右滑动时同一条记录的不同列要拼回一行
 *
 * 用法：node accuracy_regression_test.js
 */

"use strict";

require("../src/core/normalize.js");
const ledger = require("../src/core/ledger.js");
const columns = require("../src/core/columns.js");
const reconcile = require("../src/core/reconcile.js");
const session = require("../src/core/session.js");
const norm = require("../src/core/normalize.js");
const diagnose = require("../src/core/diagnose.js");
const scan = require("../src/page/scan.js");

let pass = 0;
const ok = (msg, cond, extra) => {
  if (cond) {
    pass++;
    console.log("  ✓", msg);
  } else {
    console.log("  ✗", msg, extra === undefined ? "" : "→ " + extra);
    process.exitCode = 1;
  }
};

console.log("\n[1] 状态不能把“还在办”认成“已办结”");
ok("statusEquivalent(已办理, 已办结) = false", !norm.statusEquivalent("已办理", "已办结"));
ok("statusEquivalent(已堤交, 已提交) = true", norm.statusEquivalent("已堤交", "已提交"));
ok("statusEquivalent(待处埋, 待处理) = true", norm.statusEquivalent("待处埋", "待处理"));
ok("statusEquivalent(处理中, 待处理) = false", !require("../src/core/normalize.js").statusEquivalent("处理中", "待处理"));

console.log("\n[2] 空列配对 = 明确不比内容，不退回老字段");
{
  const s = { orderId: "A", status: "处理中", owner: "张三", phone: "13800000000", subject: "路灯", cells: ["A", "处理中"] };
  const l = { orderId: "A", status: "已办结", owner: "李四", phone: "13900000000", subject: "退耕还林", cells: ["A", "已办结"] };
  const r = reconcile.comparePair(s, l, {}, []);
  ok("comparePair 不产生任何内容差异", r.deltas.length === 0, JSON.stringify(r.deltas));
}

console.log("\n[3] 行序对齐不受两边标题行数影响");
{
  const long1 = "这是一段长度超过二十个字的说明文字，用来逼出按行序对齐";
  const long2 = "这是另一段长度超过二十个字的备注文字，同样没有唯一列";
  const sys = ledger.parseRows([
    ["某系统报表"],
    ["生成时间：2026-11-29"],
    ["说明", "备注"],
    [long1, long2],
    [long1, long2],
  ], { source: "system" });
  const led = ledger.parseRows([
    ["说明", "备注"],
    [long1, long2],
    [long1, long2],
  ], { source: "ledger" });
  ok("页面落到行序键", sys.rowOrder === true, JSON.stringify(sys.keyCols));
  ok("台账落到行序键", led.rowOrder === true, JSON.stringify(led.keyCols));
  ok("两边第一条都是 @1", sys.orders[0].orderId === "@1" && led.orders[0].orderId === "@1",
    sys.orders.map((o) => o.orderId).join(",") + " / " + led.orders.map((o) => o.orderId).join(","));
  const rr = reconcile.reconcile(sys.orders, led.orders, { columnPairs: [], deferMissingInSystem: false });
  ok("同一份数据 0 差异、2 条都配上", rr.diffs.length === 0 && rr.stats.matchedCount === 2,
    JSON.stringify(rr.stats));
  ok("报表行号仍保留 Excel 物理行号", led.orders[0].rowIndex === 2, led.orders[0].rowIndex);
}

console.log("\n[4] 复合键是结构键，必须原文比较");
{
  const rows = [
    ["参数", "类型", "说明"],
    ["名称", "类型", "状态", "说明"],
    ["size", "string", "启用", "重复说明"],
    ["size", "number", "启用", "重复说明"],
    ["class-name", "string", "启用", "重复说明"],
    ["classname", "string", "启用", "重复说明"],
  ];
  const p = ledger.parseRows(rows, { source: "system" });
  ok("识别成复合键", Array.isArray(p.keyCols) && p.keyCols.length > 1, JSON.stringify(p.keyCols));
  ok("复合键标记为软键", p.softKey === true);
  ok("class-name 与 classname 没有被归一化撞键", p.orders[2].orderId !== p.orders[3].orderId,
    p.orders.map((o) => o.orderId).join(" | "));
  const same = ledger.parseRows(rows, { source: "ledger" });
  const rr = reconcile.reconcile(p.orders, same.orders, { columnPairs: [], deferMissingInSystem: false });
  ok("两边同一张复合键表 0 差异", rr.diffs.length === 0, JSON.stringify(rr.stats));
}

console.log("\n[5] 复合键的每一列都不参与内容比对");
{
  const sys = [
    { ci: 0, name: "参数", role: null, type: "short", values: ["a"], samples: ["a"] },
    { ci: 1, name: "类型", role: null, type: "short", values: ["string"], samples: ["string"] },
    { ci: 2, name: "说明", role: null, type: "short", values: ["x"], samples: ["x"] },
  ];
  const led = [
    { ci: 0, name: "参数", role: null, type: "short", values: ["a"], samples: ["a"] },
    { ci: 1, name: "类型", role: null, type: "short", values: ["string"], samples: ["string"] },
    { ci: 2, name: "说明", role: null, type: "short", values: ["x"], samples: ["x"] },
  ];
  const p = columns.pairColumns(sys, led, { sysKeyCi: [0, 1], ledKeyCi: [0, 1] });
  ok("只配剩下的「说明」", p.pairs.length === 1 && p.pairs[0].sysCi === 2 && p.pairs[0].ledCi === 2,
    JSON.stringify(p.pairs));
}

console.log("\n[6] 翻页累积不能吞掉软键和重复编号");
{
  const m = new Map();
  session.addPage(m, [
    { orderId: "class-name", softKey: true, cells: ["class-name", "类名", "string"] },
    { orderId: "classname", softKey: true, cells: ["classname", "另一个", "string"] },
  ]);
  ok("class-name / classname 各保留一条", m.size === 2, m.size);

  const d = new Map();
  session.addPage(d, [
    { orderId: "A001", softKey: false, cells: ["A001", "第一笔", "10"] },
    { orderId: "A001", softKey: false, cells: ["A001", "第二笔", "20"] },
  ]);
  ok("同一编号的两条不同记录都保留", d.size === 2, d.size);

  const once = session.pageSignature([
    { orderId: "A001", softKey: false, cells: ["A001", "处理中"] },
  ], [{ name: "编号" }, { name: "状态" }]);
  const changed = session.pageSignature([
    { orderId: "A001", softKey: false, cells: ["A001", "已办结"] },
  ], [{ name: "编号" }, { name: "状态" }]);
  ok("编号不变但状态变化，页面指纹会变化", once !== changed);
}

console.log("\n[7] 左右滑动：同一条记录的新列拼回旧行");
{
  const p1 = [
    { ci: 0, name: "编号", role: null, type: "short", samples: ["A"], values: ["A"] },
    { ci: 1, name: "名称", role: null, type: "short", samples: ["甲"], values: ["甲"] },
    { ci: 2, name: "数量", role: null, type: "number", samples: ["10"], values: ["10"] },
  ];
  const p2 = [
    { ci: 0, name: "编号", role: null, type: "short", samples: ["A"], values: ["A"] },
    { ci: 1, name: "名称", role: null, type: "short", samples: ["甲"], values: ["甲"] },
    { ci: 2, name: "单价", role: null, type: "number", samples: ["9.5"], values: ["9.5"] },
  ];
  const a = session.mergeLayout([], p1);
  const m = new Map();
  session.addPage(m, [
    session.alignOrder({ orderId: "A", softKey: false, cells: ["A", "甲", "10"] }, p1, a.map, a.meta.length),
  ]);
  const b = session.mergeLayout(a.meta, p2);
  session.addPage(m, [
    session.alignOrder({ orderId: "A", softKey: false, cells: ["A", "甲", "9.5"] }, p2, b.map, b.meta.length),
  ]);
  const one = Array.from(m.values())[0];
  ok("规范列包含左右两屏的全部列",
    b.meta.map((c) => c.name).join(",") === "编号,名称,数量,单价",
    b.meta.map((c) => c.name).join(","));
  ok("同一条记录仍然只有一行", m.size === 1, m.size);
  ok("数量与单价同时保留", one.cells.join(",") === "A,甲,10,9.5", one.cells.join(","));
}

console.log("\n[8] 重复编号在横滑补列后也不能复制成新记录");
{
  const p1 = [
    { ci: 0, name: "编号", role: null, type: "short", samples: ["A"], values: ["A"] },
    { ci: 1, name: "名称", role: null, type: "short", samples: ["甲"], values: ["甲"] },
    { ci: 2, name: "数量", role: null, type: "number", samples: ["10"], values: ["10"] },
  ];
  const p2 = [
    { ci: 0, name: "编号", role: null, type: "short", samples: ["A"], values: ["A"] },
    { ci: 1, name: "名称", role: null, type: "short", samples: ["甲"], values: ["甲"] },
    { ci: 2, name: "单价", role: null, type: "number", samples: ["100"], values: ["100"] },
  ];
  const a = session.mergeLayout([], p1);
  const m = new Map();
  session.addPage(m, [
    session.alignOrder({ orderId: "A", softKey: false, cells: ["A", "甲", "10"] }, p1, a.map, a.meta.length),
    session.alignOrder({ orderId: "A", softKey: false, cells: ["A", "乙", "20"] }, p1, a.map, a.meta.length),
  ]);
  const b = session.mergeLayout(a.meta, p2);
  session.addPage(m, [
    session.alignOrder({ orderId: "A", softKey: false, cells: ["A", "甲", "100"] }, p2, b.map, b.meta.length),
    session.alignOrder({ orderId: "A", softKey: false, cells: ["A", "乙", "200"] }, p2, b.map, b.meta.length),
  ]);
  ok("横滑前后仍然只有两条 A", m.size === 2, m.size);
  const vals = Array.from(m.values()).map((o) => o.cells.join(","));
  ok("第一条保存了数量和单价", vals.includes("A,甲,10,100"), vals.join(" / "));
  ok("第二条保存了数量和单价", vals.includes("A,乙,20,200"), vals.join(" / "));
}
console.log("\n[9] 横向滚动后没有表头，不能把第一条数据当列名");
{
  const bad = [
    ["归母净利润(元)", "1347.78亿", "1266.07亿", "856.65亿", "1110.08亿"],
    ["扣非净利润(元)", "1437.73亿", "1173.92亿", "862.40亿", "841.63亿"],
    ["营业总收入(元)", "1.05万亿", "1.03万亿", "9137.89亿", "8803.55亿"],
  ];
  const r = ledger.parseRows(bad, { source: "system" });
  ok("数据行不会被当成表头", r.headerIndex === -1, r.headerIndex);
  ok("不会产出错位记录（避免 21 条变 41 条）", r.orders.length === 0, r.orders.length);
  ok("金额列名会被标记为可疑", ledger.isSuspiciousHeaderCell("1347.78亿"));
  ok("年份列名仍被允许", !ledger.isSuspiciousHeaderCell("2025"));

  const good = [
    ["科目\\年度", "2025", "2024", "2023"],
    ["归母净利润(元)", "1347.78亿", "1266.07亿", "856.65亿"],
    ["扣非净利润(元)", "1437.73亿", "1173.92亿", "862.40亿"],
    ["营业总收入(元)", "1.05万亿", "1.03万亿", "9137.89亿"],
  ];
  const g = ledger.parseRows(good, { source: "system" });
  ok("有真实年份表头时仍能正常读入", g.headerIndex === 0 && g.orders.length === 3,
    `${g.headerIndex}/${g.orders.length}`);
}

console.log("\n[10] AI 质量诊断能识别“186 条差异”这类高误报结果");
{
  const fakeResult = {
    stats: {
      systemCount: 41, ledgerCount: 21, matchedCount: 20,
      fieldMismatch: 165, missingInLedger: 21, pendingMissingInSystem: 1,
    },
    diffs: Array.from({ length: 186 }, () => ({})),
    columnPairs: Array.from({ length: 23 }, () => ({ how: "表头相同" })),
    columnInfo: { sysOnly: Array.from({ length: 23 }, () => ({ name: "1347.78亿" })), ledOnly: [] },
    warnings: [],
  };
  const meta = Array.from({ length: 48 }, (_, i) => ({
    name: i < 24 ? (i === 0 ? "科目\\年度" : "2025") : "1347.78亿",
  }));
  const d = diagnose.diagnose(fakeResult, { systemMeta: meta, rounds: 2, finalized: false });
  ok("高误报结果给低可信度", d.score < 40, d.score);
  ok("能指出数值列名风险", d.reasons.some((r) => r.code === "header_value_columns"));
  ok("能指出条数差风险", d.reasons.some((r) => r.code === "count_gap"));
  ok("会明确告诉用户先别改台账", d.actions.some((a) => a.includes("清空")));

  const clean = {
    stats: { systemCount: 21, ledgerCount: 21, matchedCount: 21, fieldMismatch: 0, missingInLedger: 0, pendingMissingInSystem: 0 },
    diffs: [], columnPairs: Array.from({ length: 23 }, () => ({ how: "表头相同" })),
    columnInfo: { sysOnly: [], ledOnly: [] }, warnings: [],
  };
  const dc = diagnose.diagnose(clean, { systemMeta: meta.slice(0, 24), rounds: 1, finalized: true });
  ok("干净结果给高可信度", dc.score >= 85, dc.score);
}
console.log("\n[11] 横滑后不能从主财务表切到旁边的小表");
{
  const mainRows = [
    ["科目\\年度", "2025", "2024", "2023"],
    ["归母净利润(元)", "1347.78亿", "1266.07亿", "856.65亿"],
    ["扣非净利润(元)", "1437.73亿", "1173.92亿", "862.40亿"],
  ];
  const decoyRows = [
    ["科目", "金额"],
    ["流动资产", "2696.47亿元"],
    ["无形资产", "85.22亿元"],
  ];
  const cands = [
    { kind: "table", el: { tagName: "TABLE" }, rows: decoyRows },
    { kind: "table", el: { tagName: "TABLE" }, rows: mainRows },
  ];
  const picked = scan.pickPreferred(cands, null, ["科目\\年度", "2025", "2024", "2023"]);
  ok("优先找回表头一致的主表", picked && picked.cand.rows[0][0] === "科目\\年度",
    picked && picked.cand.rows[0][0]);
  ok("旁边的小表不会被误选", picked && picked.cand.rows[1][0] === "归母净利润(元)");

  const sameEl = { tagName: "TABLE" };
  const bodyCand = [{ kind: "table", el: sameEl, rows: [
    ["归母净利润(元)", "1347.78亿", "1266.07亿", "856.65亿"],
    ["扣非净利润(元)", "1437.73亿", "1173.92亿", "862.40亿"],
  ] }];
  const synth = scan.pickPreferred(bodyCand, sameEl, ["科目\\年度", "2025", "2024", "2023"]);
  ok("主表只剩表体时，可按上一屏表头恢复", synth && synth.synthesizeHeader === true,
    JSON.stringify(synth));
}
console.log(`\n${process.exitCode ? "✗ 有用例失败" : "✓"} 准确性回归 ${pass} 项全部通过`);

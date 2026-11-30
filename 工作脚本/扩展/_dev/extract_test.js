/**
 * extract_test.js —— 采集层（卡片 / 键值区 / 重复列表 / 续表 / 体检 / 稳定性）
 *
 * 这一层的错误和核对层不一样：它不会算错，而是"少读一条"或"多读一条"。
 * 少读 → 用户以为台账多录了；多读 → 用户以为台账漏录了。两种都很伤人。
 * 所以这里盯的是门槛和边界：什么该认、什么坚决不认。
 */

"use strict";

const path = require("path");

require(path.resolve(__dirname, "../src/core/normalize.js"));
const ledger = require(path.resolve(__dirname, "../src/core/ledger.js"));
// 加载顺序必须和 background.js 的注入顺序一致：util → 各探测器 → registry
require(path.resolve(__dirname, "../src/page/extract/util.js"));
require(path.resolve(__dirname, "../src/page/extract/form.js"));
const card = require(path.resolve(__dirname, "../src/page/extract/card.js"));
const kv = require(path.resolve(__dirname, "../src/page/extract/kv.js"));
const registry = require(path.resolve(__dirname, "../src/page/extract/registry.js"));
const scan = require(path.resolve(__dirname, "../src/page/scan.js"));
const coverage = require(path.resolve(__dirname, "../src/core/coverage.js"));
const stability = require(path.resolve(__dirname, "../src/page/stability.js"));

let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`✓ ${name}`);
  } else {
    fail++;
    console.log(`✗ ${name}`);
    if (detail !== undefined) console.log("   ", JSON.stringify(detail, null, 1));
  }
}

function eq(name, actual, expect) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expect);
  ok(name, a === e, { actual: a, expect: e });
}

// ==================================================== 1. 标签值拆分
{
  const p1 = card.splitPair("办理状态：已办结");
  ok("冒号（全角）能拆", p1 && p1.label === "办理状态" && p1.value === "已办结");

  const p2 = card.splitPair("备注: 已电话联系");
  ok("冒号（半角）能拆", p2 && p2.label === "备注" && p2.value === "已电话联系");

  ok("没有冒号不拆", card.splitPair("2026-11-28") === null);
  ok("冒号前太长不拆", card.splitPair("这是一句很长的说明文字超过了标签长度限制：值") === null);
  ok("空值不拆", card.splitPair("办理状态：") === null);
  ok("空串不拆", card.splitPair("") === null);
  ok("纯数字不当标签", card.splitPair("12345：abc") === null);
}

// ==================================================== 2. 卡片成表
{
  const list = [
    [{ label: "工单编号", value: "A01" }, { label: "状态", value: "已办结" }],
    [{ label: "工单编号", value: "A02" }, { label: "负责人", value: "张三" }],
    [{ label: "工单编号", value: "A03" }, { label: "状态", value: "已提交" }, { label: "负责人", value: "李四" }],
  ];
  const rows = card.buildRows(list);
  eq("表头是标签并集且保序", rows[0], ["工单编号", "状态", "负责人"]);
  eq("第一张卡片按表头顺序落位", rows[1], ["A01", "已办结", ""]);
  eq("缺字段补空串", rows[2], ["A02", "", "张三"]);
  eq("字段顺序不影响对齐", rows[3], ["A03", "已提交", "李四"]);
  eq("行数 = 卡片数 + 表头", rows.length, 4);

  const v3 = card.scorePairs(list);
  ok("3 张结构良好的卡片通过", v3.ok && v3.conf >= 0.62, v3);
}

// ==================================================== 3. 卡片误判防线
{
  ok("2 张不够（防止把两栏布局当卡片）", !card.scorePairs([
    [{ label: "姓名", value: "张三" }],
    [{ label: "姓名", value: "李四" }],
  ]).ok);

  const ops = [
    [{ label: "编辑", value: "编辑" }, { label: "删除", value: "删除" }],
    [{ label: "编辑", value: "编辑" }, { label: "删除", value: "删除" }],
    [{ label: "编辑", value: "编辑" }, { label: "删除", value: "删除" }],
  ];
  ok("操作按钮组被拒", !card.scorePairs(ops).ok);

  const oneField = [
    [{ label: "状态", value: "已办结" }],
    [{ label: "状态", value: "已提交" }],
    [{ label: "状态", value: "已过审" }],
  ];
  ok("只有一组字段被拒（更像单列列表，不是卡片）", !card.scorePairs(oneField).ok);
}

// ==================================================== 4. 键值区
{
  const pairs = kv.linesToPairs([
    "工单编号：12345-0921",
    "受理日期：2026-11-28",
    "办理状态：已办结",
    "负责人：张三",
  ]);
  eq("四行文本读成四组", pairs.length, 4);
  ok("标签值正确", pairs[0].label === "工单编号" && pairs[0].value === "12345-0921", pairs[0]);

  const bare = kv.linesToPairs(["工单编号", "12345-0921", "受理日期", "2026-11-28"], true);
  eq("允许无冒号紧邻时读成两组", bare.length, 2);
  eq("不允许紧邻时读不出来", kv.linesToPairs(["工单编号", "12345-0921"], false).length, 0);

  ok("3 组不够（详情区门槛是 4）", !kv.scorePairs([
    { label: "编号", value: "12345" },
    { label: "日期", value: "2026-11-28" },
    { label: "状态", value: "已办结" },
  ]).ok);

  ok("4 组数据型通过", kv.scorePairs([
    { label: "工单编号", value: "12345-0921" },
    { label: "受理日期", value: "2026-11-28" },
    { label: "办理状态", value: "已办结" },
    { label: "负责人", value: "张三经办" },
  ]).ok);

  const formLike = [
    { label: "编号", value: "全部" },
    { label: "状态", value: "全部" },
    { label: "日期", value: "全部" },
    { label: "部门", value: "全部" },
  ];
  ok("查询表单的值不像数据，被拒", !kv.scorePairs(formLike).ok);

  const rows = kv.buildRows([
    { label: "工单编号", value: "12345-0921" },
    { label: "受理日期", value: "2026-11-28" },
    { label: "办理状态", value: "已办结" },
    { label: "负责人", value: "张三经办" },
  ]);
  eq("键值区产出两行（表头 + 值）", rows.length, 2);
  eq("第一行是列名", rows[0][0], "工单编号");
  eq("第二行是值", rows[1][0], "12345-0921");
}

// ==================================================== 5. 重复列表的菜单防线
{
  ok("菜单被判为菜单", registry.isMenuLike([["文件", "文件"], ["编辑", "编辑"], ["视图", "视图"]]));
  ok("真实编号不被当菜单", !registry.isMenuLike([
    ["12345-0921", "路灯不亮"],
    ["12345-0922", "井盖缺失"],
    ["12345-0923", "垃圾清运"],
  ]));
}

// ==================================================== 6. 续表合并
{
  const HEAD = ["工单编号", "办理状态"];
  const base = {
    kind: "table",
    el: { contains: () => false, getBoundingClientRect: null },
    rows: [HEAD.slice(), ["A01", "已办结"], ["A02", "已提交"]],
  };
  const other = {
    kind: "table",
    el: { contains: () => false },
    rows: [HEAD.slice(), ["A03", "已办结"], ["A04", "已提交"]],
  };
  const r1 = scan.mergeSameHeaderBlocks({ cand: base }, [base, other]);
  eq("同表头的续表被接上", r1.extra, 2);
  eq("接上后行数（表头1 + 数据4）", r1.rows.length, 5);
  ok("续表的表头没有变成数据行", r1.rows.filter((r) => r[0] === "工单编号").length === 1, r1.rows);

  const overlap = {
    kind: "table",
    el: { contains: () => false },
    rows: [HEAD.slice(), ["A01", "已办结"], ["A02", "已提交"]],
  };
  const r2 = scan.mergeSameHeaderBlocks({ cand: base }, [base, overlap]);
  eq("数据重复超过 30% 不拼（防重渲染）", r2.extra, 0);

  const diff = {
    kind: "table",
    el: { contains: () => false },
    rows: [["编号", "金额"], ["B01", "100"], ["B02", "200"]],
  };
  const r3 = scan.mergeSameHeaderBlocks({ cand: base }, [base, diff]);
  eq("表头不同不拼", r3.extra, 0);

  const narrow = {
    kind: "table",
    el: { contains: () => false },
    rows: [
      ["工单编号", "办理状态", "备注", "时间"],
      ["A05", "已办结", "无", "2026-11-28"],
      ["A06", "已提交", "无", "2026-11-29"],
    ],
  };
  const r4 = scan.mergeSameHeaderBlocks({ cand: base }, [base, narrow]);
  eq("列数差超过 1 不拼（形状不同的两张表）", r4.extra, 0);
}

// ==================================================== 7. 漏采体检
{
  const alarm = coverage.check({ parsed: 20, expected: 20, collected: 20, pagination: { total: 137 }, pagesScanned: 1 });
  ok("总数差得多 → alarm", alarm.level === "alarm", alarm);
  ok("alarm 会说明差多少", /还差 117 条/.test(alarm.messages[0]), alarm.messages);

  const pageGap = coverage.check({
    parsed: 20, expected: 20, collected: 190,
    pagination: { total: 200, pages: 10, page: 9 }, pagesScanned: 9,
  });
  ok("页数没翻完 → warn（差得不多）", pageGap.level === "warn", pageGap);
  ok("提醒还有几页没翻", pageGap.messages.some((m) => /还有 1 页没翻/.test(m)), pageGap.messages);

  const over = coverage.check({ parsed: 20, expected: 20, collected: 140, pagination: { total: 137 }, pagesScanned: 7, dupCount: 3 });
  ok("采多了会提示可能重复", over.messages.some((m) => /重复/.test(m)), over.messages);

  const one = coverage.check({ parsed: 20, expected: 21, collected: 20, pagination: {}, pagesScanned: 1 });
  ok("只差一条不报警（表头/合计行正常跳过）", one.level === "ok" && !one.messages.length, one);

  const good = coverage.check({ parsed: 20, expected: 20, collected: 137, pagination: { total: 137, pages: 7 }, pagesScanned: 7 });
  ok("全部对齐 → ok", good.level === "ok" && !good.messages.length, good);
}

// ==================================================== 8. 稳定性
{
  const g = stability.create({ silenceMs: 5, minIntervalMs: 0, maxScans: 2, maxPages: 3, timeoutMs: 5000 });
  ok("初始可扫", g.canScan().ok);
  g.countScan();
  g.countScan();
  const over = g.canScan();
  ok("超过扫描上限后不可扫", !over.ok && /2 次/.test(over.reason), over);

  g.reset();
  ok("reset 后恢复", g.canScan().ok && g.status().scans === 0);

  g.stop("手动停了");
  const stopped = g.canScan();
  ok("急停后不可扫", !stopped.ok && stopped.reason === "手动停了", stopped);
  ok("急停后 schedule 不再排任务", g.schedule(() => {}) === false);

  const g2 = stability.create({ maxPages: 2 });
  g2.countPage(5);
  ok("页数超过上限后不可扫", !g2.canScan().ok, g2.canScan());
}

// ==================================================== 9. 静默窗口只触发一次
(async () => {
  const g = stability.create({ silenceMs: 20, minIntervalMs: 0 });
  let fires = 0;
  for (let i = 0; i < 5; i++) g.schedule(() => { fires++; });
  await new Promise((r) => setTimeout(r, 60));
  ok("连续 5 次变化只解析 1 次", fires === 1, { fires });

  console.log("\n----------------------------------------");
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  if (fail) process.exit(1);
})();

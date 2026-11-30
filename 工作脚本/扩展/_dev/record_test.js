/**
 * record_test.js —— 统一记录模型与身份判定
 *
 * 这一层是后面所有阶段的底座，出错的后果和别处不一样：
 * 往返丢一个字段 → 核对时那一列变成空 → 报出一片假差异；
 * 身份算错 → 重扫时把旧记录当新记录，条数越滚越多。
 * 所以这里逐条盯死，而不是"跑通就算"。
 */

"use strict";

const path = require("path");
const assert = require("assert");

require(path.resolve(__dirname, "../src/core/normalize.js"));
const ledger = require(path.resolve(__dirname, "../src/core/ledger.js"));
const record = require(path.resolve(__dirname, "../src/core/record.js"));
const identity = require(path.resolve(__dirname, "../src/core/identity.js"));

let pass = 0;
let fail = 0;

function ok(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`✓ ${name}`);
  } else {
    fail++;
    console.log(`✗ ${name}`);
    if (detail !== undefined) console.log("   ", detail);
  }
}

// ---------------------------------------------------------------- 往返无损
const ROWS = [
  ["工单编号", "受理日期", "联系电话", "诉求主题", "办理状态", "承办人", "备注"],
  ["12345-0921", "2026-11-28", "13800138000", "路灯不亮", "已办结", "张三", ""],
  ["12345-0922", "2026-11-29", "13900139000", "占道经营", "已提交", "李四", "已电话回访"],
  ["12345-0923", "2026-11-30", "13700137000", "噪音扰民", "已过审", "王五", ""],
];
const HEADERS = ROWS[0];
const parsed = ledger.parseRows(ROWS, { source: "ledger" });

function cellsEqual(a, b) {
  const trim = (arr) => {
    const x = (arr || []).slice();
    while (x.length && !String(x[x.length - 1] || "").trim()) x.pop();
    return x.map((v) => String(v == null ? "" : v).trim());
  };
  return JSON.stringify(trim(a)) === JSON.stringify(trim(b));
}

function orderMismatch(a, b) {
  const bad = [];
  const keys = ["orderId", "softKey", "rowIndex", "source", "confidence", "phone", "subject", "owner", "status"];
  for (const k of keys) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) bad.push(`${k}: ${JSON.stringify(a[k])} → ${JSON.stringify(b[k])}`);
  }
  if (!cellsEqual(a.cells, b.cells)) bad.push(`cells 不一致\n    前: ${JSON.stringify(a.cells)}\n    后: ${JSON.stringify(b.cells)}`);
  return bad;
}

{
  const bad = [];
  for (const o of parsed.orders) {
    const u = record.fromOrder(o, { headers: HEADERS, keyCols: 0 });
    const back = record.toOrder(u);
    bad.push(...orderMismatch(o, back).map((m) => `${o.orderId} ${m}`));
  }
  ok(`台账记录往返无损（${parsed.orders.length} 条）`, bad.length === 0, bad);
}

{
  // 软键记录：顺序号被推断成键，往返后不能丢掉 softKey 标记
  const soft = { orderId: "class-name", cells: ["class-name", "王五"], softKey: true, rowIndex: 7, source: "system", confidence: 1 };
  const u = record.fromOrder(soft, { headers: ["属性", "值"] });
  const back = record.toOrder(u);
  ok("软键记录往返无损", orderMismatch(soft, back).length === 0, orderMismatch(soft, back));
  ok("软键标记被保留", back.softKey === true, back);
}

{
  // 空表头要有稳定占位，否则预览里是一排空白列
  const u = record.fromOrder({ orderId: "A1", cells: ["A1", "x"] }, { headers: ["", null] });
  ok("空表头回退为「列N」", u.fields[0].k === "列1" && u.fields[1].k === "列2", u.fields.map((f) => f.k));
}

{
  // 列名比单元格多时，补齐但值留空——不能凭空造值
  const u = record.fromOrder({ orderId: "A1", cells: ["A1"] }, { headers: ["编号", "日期", "状态"] });
  ok("表头多于单元格时补空值", u.fields.length === 3 && u.fields[2].v === "", u.fields);
}

// ---------------------------------------------------------------- 对齐键标记
{
  const u = record.fromOrder(parsed.orders[0], { headers: HEADERS, keyCols: 0 });
  ok("单列键被标为 key", u.fields[0].role === "key" && u.fields[1].role === "", u.fields.map((f) => f.role));
}
{
  const u = record.fromOrder(parsed.orders[0], { headers: HEADERS, keyCols: [0, 1] });
  ok("复合键两列都被标为 key", u.fields[0].role === "key" && u.fields[1].role === "key", u.fields.map((f) => f.role));
}

// ---------------------------------------------------------------- 校验
{
  const good = record.fromOrder(parsed.orders[0], {
    headers: HEADERS,
    origin: { detector: "table", page: 1 },
  });
  ok("正常记录校验通过", record.validate(good).length === 0, record.validate(good));

  const noOrigin = record.fromOrder(parsed.orders[0], { headers: HEADERS });
  delete noOrigin.origin.detector;
  ok("缺来源会被拒", record.validate(noOrigin).some((m) => m.includes("来源")), record.validate(noOrigin));

  const emptyKey = record.fromOrder({ orderId: "", cells: [""] }, { headers: ["编号"] });
  ok("空对齐键会被拒", record.validate(emptyKey).some((m) => m.includes("对齐键")), record.validate(emptyKey));

  const badConf = record.fromOrder(parsed.orders[0], { headers: HEADERS });
  badConf.conf = 1.5;
  ok("置信度越界会被拒", record.validate(badConf).some((m) => m.includes("conf")), record.validate(badConf));

  const badState = record.fromOrder(parsed.orders[0], { headers: HEADERS });
  badState.state = "maybe";
  ok("未知状态会被拒", record.validate(badState).some((m) => m.includes("状态")), record.validate(badState));
}

// ---------------------------------------------------------------- 快照
{
  const a = record.fromOrder(parsed.orders[0], {
    headers: HEADERS,
    origin: { detector: "table", page: 2, scan: 1, at: 111, url: "https://a" },
  });
  const b = record.fromOrder(parsed.orders[0], {
    headers: HEADERS,
    origin: { detector: "table", page: 2, scan: 9, at: 999, url: "https://b" },
  });
  identity.assignRids([a], { path: "t:0", page: 2 });
  identity.assignRids([b], { path: "t:0", page: 2 });
  ok("快照不含时间/次数/网址（否则没法 diff）", record.snapshot([a]) === record.snapshot([b]), record.snapshot([a]));
  ok("快照含身份与字段", record.snapshot([a]).includes('"rid"') && record.snapshot([a]).includes("12345-0921"));
}

// ---------------------------------------------------------------- 身份
{
  const r1 = identity.rid(["system", "table:1>tr:2", 1, 5]);
  const r2 = identity.rid(["system", "table:1>tr:2", 1, 5]);
  const r3 = identity.rid(["system", "table:1>tr:2", 2, 5]);
  ok("同一位置的身份稳定", r1 === r2, `${r1} vs ${r2}`);
  ok("换页后身份不同", r1 !== r3, `${r1} vs ${r3}`);
}
{
  const list = [0, 1, 2, 3].map((i) => record.fromOrder(parsed.orders[i % parsed.orders.length], { headers: HEADERS }));
  identity.assignRids(list, { path: "table:0", page: 1 });
  const set = new Set(list.map((r) => r.rid));
  ok("批内身份互不相同", set.size === list.length, list.map((r) => r.rid));
  ok("每一条都有身份", list.every((r) => /^r[0-9a-z]+$/.test(r.rid || "")), list.map((r) => r.rid));
}

// ---------------------------------------------------------------- 页边界
{
  const same = identity.pageBoundary(
    { pagination: "第 1/5 页", ids: ["A", "B", "C"] },
    { pagination: "第 1/5 页", ids: ["A", "B", "C"] }
  );
  ok("同一屏重扫不算翻页", same.isNew === false, same);

  const flipped = identity.pageBoundary(
    { pagination: "第 1/5 页", ids: ["A", "B", "C"] },
    { pagination: "第 2/5 页", ids: ["D", "E", "F"] }
  );
  ok("分页文字变 + 记录全换 = 翻页", flipped.isNew === true, flipped);

  // 滚动加载没有分页文字，只能靠记录替换率
  const scroll = identity.pageBoundary(
    { pagination: "", ids: ["A", "B", "C"] },
    { pagination: "", ids: ["D", "E", "F"] }
  );
  ok("无分页文字时按记录替换判翻页", scroll.isNew === true, scroll);

  // 页面动态插了一行，不能当成翻页，否则页号会乱涨
  const insert = identity.pageBoundary(
    { pagination: "第 1/5 页", ids: ["A", "B", "C", "D"] },
    { pagination: "第 1/5 页", ids: ["X", "A", "B", "C", "D"] }
  );
  ok("只插入一行不判翻页", insert.isNew === false, insert);

  const empty = identity.pageBoundary(null, { pagination: "", ids: ["A"] });
  ok("首屏不判翻页", empty.isNew === false, empty);
}

// ---------------------------------------------------------------- 重复判定
{
  const base = { orderId: "12345-0001", cells: ["12345-0001", "路灯不亮", "已办结"] };
  const a = record.fromOrder(base, { headers: ["编号", "主题", "状态"] });
  const b = record.fromOrder(Object.assign({}, base), { headers: ["编号", "主题", "状态"] });
  identity.assignRids([a, b], { path: "table:0", page: 1 });
  // 手工改身份，模拟"两条不同来源、内容却一样"
  b.rid = "rDIFFERENT";
  const n = identity.markDuplicates([a, b]);
  ok("内容全同、身份不同 → 标 dup", n === 1 && b.dup === a.rid, { n, a: a.rid, b: b.dup });
  ok("原始那条不被标", a.dup === null, a.dup);
}
{
  const a = record.fromOrder({ orderId: "A", cells: ["A", "x"] }, { headers: ["k", "v"] });
  identity.assignRids([a, a], { path: "t", page: 1 });
  const n = identity.markDuplicates([a, a]);
  ok("同一次观察被扫两遍不算重复录入", n === 0, n);
}
{
  const x = record.fromOrder({ orderId: "", cells: ["", ""] }, { headers: ["k", "v"] });
  const y = record.fromOrder({ orderId: "", cells: ["", ""] }, { headers: ["k", "v"] });
  identity.assignRids([x, y], { path: "t", page: 1 });
  y.rid = "rOTHER";
  ok("空行不互相标重复", identity.markDuplicates([x, y]) === 0);
}

// ---------------------------------------------------------------- 批量入口（页面主链路走这条）
{
  const recs = record.fromOrders(parsed.orders, {
    headers: HEADERS,
    keyCols: 0,
    origin: { detector: "table", page: 2, path: "div:0>table:1", region: "主表" },
  });
  ok("批量入口条数正确", recs.length === parsed.orders.length, recs.length);
  ok("页内序号从 1 连着排", recs.every((r, i) => r.seq === i + 1), recs.map((r) => r.seq));
  ok("位置与行号沿用了台账行号", recs.every((r, i) => r.origin.row === parsed.orders[i].rowIndex), recs.map((r) => r.origin.row));
  ok("公共来源被整批带上", recs.every((r) => r.origin.page === 2 && r.origin.detector === "table" && r.origin.path === "div:0>table:1"));
  ok("每批都通过校验", recs.every((r) => record.validate(r).length === 0), recs.flatMap((r) => record.validate(r)));

  identity.assignRids(recs, { path: "div:0>table:1", page: 2 });
  ok("批量身份互不相同", new Set(recs.map((r) => r.rid)).size === recs.length);
  ok("整批往返仍然无损", recs.every((r, i) => orderMismatch(parsed.orders[i], record.toOrder(r)).length === 0),
    recs.flatMap((r, i) => orderMismatch(parsed.orders[i], record.toOrder(r))));
}

// ---------------------------------------------------------------- 置信度可逐行给
{
  // 以后卡片/图片探测器要按行给把握程度，这里先保证接口能按行给、且会落到记录上
  const recs = record.fromOrders(parsed.orders, {
    headers: HEADERS,
    conf: (o, i) => (i === 0 ? 0.55 : 0.9),
    origin: { detector: "card", page: 1 },
  });
  ok("置信度可以逐行指定", recs[0].conf === 0.55 && recs[1].conf === 0.9, recs.map((r) => r.conf));
  ok("低置信被记下来（预览里要标出来）", recs[0].conf < 0.7);
}

// ---------------------------------------------------------------- 与真实解析链对齐
{
  // 这条盯的是"新模型没有偷偷改变比对看到的东西"
  const u = record.fromOrder(parsed.orders[1], { headers: HEADERS, keyCols: parsed.keyColumn });
  const back = record.toOrder(u);
  // orderId 在台账侧就已经归一化过（去掉横线），原值留在 cells[0] 里，
  // 所以这里比的是归一化后的值，不是眼睛看到的那个。
  ok("键列标记与台账推断一致", parsed.keyColumnName === "工单编号" && back.orderId === parsed.orders[1].orderId, {
    key: parsed.keyColumnName,
    orderId: back.orderId,
  });
  ok("多字段值原样带回", back.phone === parsed.orders[1].phone && back.status === parsed.orders[1].status, {
    phone: back.phone,
    status: back.status,
  });
}

console.log("");
if (fail) {
  console.log(`✗ 统一记录模型 ${fail} 项失败，${pass} 项通过`);
  process.exit(1);
}
console.log(`✓ 统一记录模型 ${pass} 项全部通过`);

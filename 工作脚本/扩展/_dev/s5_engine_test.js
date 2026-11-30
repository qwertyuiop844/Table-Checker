/**
 * s5_engine_test.js —— S5 全链路离线测试
 *
 * 数据全部手写：
 *   · 网页侧的 10 条就是 _dev/mock-gongdan.html 第 1 页真实渲染的那 10 条；
 *   · 台账侧是 _dev/fixtures/make_s5_fixture.py 里那 12 行；
 *   · 期望结果是下面 EXPECT 里手写的，不是跑完再抄回来的。
 *
 * 用法：node _dev/s5_engine_test.js
 */

"use strict";

const fs = require("fs");
const path = require("path");

require("../src/core/normalize.js");
require("../src/core/ledger.js");
require("../src/core/columns.js");
const xlsx = require("../src/core/xlsx.js");
const workbook = require("../src/core/workbook.js");
const mappingMod = require("../src/core/mapping.js");
require("../src/core/rules.js");
require("../src/core/match.js");
require("../src/core/diff.js");
const engine = require("../src/core/engine.js");
require("../src/core/report.js");

const GD = globalThis.__GD;

const HERE = __dirname;
const FIXTURE = path.join(HERE, "fixtures", "台账_S5.xlsx");

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fail++;
    console.log("  ✗ " + name + (extra !== undefined ? "  →  " + JSON.stringify(extra) : ""));
  }
}

// 页面第 1 页的 10 条（与 mock-gongdan.html 的 ORDERS[0:10] 逐字一致）
const WEB = [
  ["GD20241126001", "13812345678", "村道排水沟堵塞影响出行", "张建国", "处理中"],
  ["GD20241126002", "13900001111", "自来水停水三天未恢复", "李秀英", "已办结"],
  ["GD20241126003", "13655558888", "低保申请进度查询", "王志强", "待处理"],
  ["GD20241126004", "13711112222", "路灯损坏需要维修", "赵春梅", "已提交"],
  ["GD20241126005", "13522223333", "邻里宅基地界址纠纷", "孙德海", "处理中"],
  ["GD20241126006", "13633334444", "村口垃圾清运不及时", "周长青", "待处理"],
  ["GD20241126007", "13844445555", "农村合作医疗报销咨询", "吴丽娟", "已办结"],
  ["GD20241126008", "13955556666", "灌溉渠年久失修漏水", "郑国平", "处理中"],
  ["GD20241126009", "13066667777", "五保户冬季取暖困难", "冯玉兰", "已提交"],
  ["GD20241126010", "13177778888", "村内道路硬化进度咨询", "陈志远", "处理中"],
];

const SYS_HEADERS = ["工单编号", "来电号码", "诉求内容", "承办单位", "办理状态"];

// 手写的期望
const EXPECT = {
  systemCount: 10,
  ledgerCount: 12,
  matched: 9,
  same: 7,
  missing: 1, // GD20241126004
  extra: 2, // 098 / 099
  fieldError: 2, // 003 状态、006 诉求
  duplicate: 1, // 005 录了两遍
  unmatched: 0, // 这批数据里没有"疑似但不敢配"的
  needReview: 1, // 006 的诉求只是加了后缀
};

function sysColsFrom(headers) {
  return headers.map((name, ci) => {
    const vals = WEB.map((r) => r[ci]);
    return {
      ci,
      name,
      type: GD.columns.inferType(vals),
      role: GD.columns.roleOf(name),
      filled: vals.length,
      uniqueRate: new Set(vals).size / vals.length,
      samples: vals.slice(0, 5),
      values: vals,
    };
  });
}

function webRecords() {
  return WEB.map((row, i) => ({
    orderId: row[0],
    fields: SYS_HEADERS.map((k, ci) => ({ k, v: row[ci] })),
    cells: row.slice(),
    origin: { page: 1, region: "主表", detector: "table", url: "mock", at: Date.now() },
    confidence: 1,
    seq: i + 1,
  }));
}

(async () => {
  const raw = fs.readFileSync(FIXTURE);
  const ab = raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
  const wb = await xlsx.read(ab);

  console.log("\n[1] 工作簿与表模型");
  ok(wb.sheets.length === 3, "读到 3 张工作表", wb.sheets.map((s) => s.name));
  const cands = workbook.candidates(wb);
  ok(cands[0].sheet.name === "工单台账", "自动选中数据表（不是第一张「说明」）", cands.map((c) => [c.sheet.name, c.orderCount]));
  const led = cands[0].model;
  ok(led.headerIndex === 2, "表头在第 3 行（上面两行是标题与分组）", led.headerIndex + 1);
  ok(led.orderCount === 12, "台账读到 12 条数据", led.orderCount);
  ok(led.records.some((r) => r.hidden), "隐藏行照样算数据，并标记为 hidden");
  const aux = led.columns.filter((c) => c.kind === "aux").map((c) => c.name || `第${c.ci + 1}列`);
  ok(aux.length === 2, "内部备注（隐藏列）与无表头列被判为辅助信息", aux);
  ok(led.columns[0].type === "code", "工单编号被认成编码，不是长文本", led.columns[0].type);

  console.log("\n[2] 值格式");
  const r4 = led.records[0];
  ok(r4.cells[6] === "2026-11-01", "日期序列号转成年月日", r4.cells[6]);
  ok(r4.display[5] === "1,200.00", "金额的原始值保持数值，显示值带千分位", [r4.cells[5], r4.display[5]]);
  ok(r4.cells[7] === "6.45%", "百分比按数值换算，不按显示位数取整", r4.cells[7]);
  ok(r4.formulas && r4.formulas["9"] === "F4*1", "公式文本保留", r4.formulas);
  ok(r4.cells[9] === "1200", "公式单元格取缓存结果", r4.cells[9]);

  console.log("\n[3] 批注绝不进数据");
  const commentCells = [];
  for (const [key, cell] of led.cells) if (cell.comment) commentCells.push(key);
  ok(commentCells.length === 2, "读到 2 个批注单元格", commentCells);
  const allValues = led.rows.flat().join("|");
  ok(allValues.indexOf("金额已与财务核对") < 0, "批注文字没有混进单元格值");

  console.log("\n[4] 字段映射");
  const sysCols = sysColsFrom(SYS_HEADERS);
  const map = mappingMod.infer(sysCols, led, { sysKeyCi: 0, ledKeyCi: 0 });
  const keys = mappingMod.keyFields(map).map((f) => `${f.sysName}↔${f.ledName}`);
  ok(keys.length === 1 && keys[0] === "工单编号↔工单编号", "自动映射认出匹配键", keys);
  const cmp = mappingMod.compareFields(map).map((f) => f.sysName);
  ok(cmp.length === 4, "默认核对 4 项（编号只用于匹配，不比内容）", cmp);
  ok(cmp.indexOf("承办单位") >= 0, "「承办单位」对上了台账的「承办人」", cmp);
  const vmap = mappingMod.validate(map, led);
  ok(!vmap.errors.length, "映射校验通过", vmap.errors);
  ok(map.fields.find((f) => f.sysName === "工单编号").enabled === false, "编号字段不参与内容比对");

  console.log("\n[5] 核对结果（手写期望）");
  const res = engine.run({
    records: webRecords(),
    sysCols,
    ledModel: led,
    mapping: map,
    opts: { ledgerPath: "台账_S5.xlsx", deferMissing: false },
  });

  ok(res.stats.systemCount === EXPECT.systemCount, `网页 ${EXPECT.systemCount} 条`, res.stats.systemCount);
  ok(res.stats.ledgerCount === EXPECT.ledgerCount, `台账 ${EXPECT.ledgerCount} 条`, res.stats.ledgerCount);
  ok(res.stats.matchedCount === EXPECT.matched, `匹配 ${EXPECT.matched} 条`, res.stats.matchedCount);
  ok(res.stats.same === EXPECT.same, `完全一致 ${EXPECT.same} 条`, res.stats.same);
  ok(res.stats.missingInLedger === EXPECT.missing, `Excel 漏录 ${EXPECT.missing} 条`, res.stats.missingInLedger);
  ok(res.stats.extraInLedger === EXPECT.extra, `Excel 多录 ${EXPECT.extra} 条`, res.stats.extraInLedger);
  ok(res.stats.fieldError === EXPECT.fieldError, `字段内容错误 ${EXPECT.fieldError} 条`, res.stats.fieldError);
  ok(res.stats.duplicate === EXPECT.duplicate, `重复记录 ${EXPECT.duplicate} 条`, res.stats.duplicate);
  ok(res.stats.unmatched === EXPECT.unmatched, `无法匹配 ${EXPECT.unmatched} 条`, res.stats.unmatched);
  ok(res.stats.needReview === EXPECT.needReview, `需人工复核 ${EXPECT.needReview} 条`, res.stats.needReview);

  const miss = res.diffs.find((d) => d.type === "missing_in_ledger");
  ok(miss && miss.orderId === "GD20241126004", "漏录的是 GD20241126004", miss && miss.orderId);

  const extras = res.diffs.filter((d) => d.type === "extra_in_ledger").map((d) => d.ledgerOrder.rowIndex).sort();
  ok(extras.length === 2 && extras[0] === 14 && extras[1] === 15, "多录的是第 14、15 行", extras);

  const st = res.diffs.find((d) => d.type === "field_error" && d.field.ledName === "状态");
  ok(st && st.systemValue === "待处理" && st.ledgerValue === "已提交", "状态差异给出两边原值", st && [st.systemValue, st.ledgerValue]);
  ok(st && st.needReview === false, "状态差异不需要复核（规则明确）", st && st.needReview);

  const subj = res.diffs.find((d) => d.type === "field_error" && d.field.ledName === "诉求内容");
  ok(subj && subj.needReview === true, "诉求只是加了后缀，标记为需复核", subj && subj.needReview);
  ok(subj && subj.evidence.ledger.row === 8, "证据指到台账第 8 行", subj && subj.evidence.ledger);

  const dup = res.diffs.find((d) => d.type === "duplicate");
  ok(dup && dup.orderId === "GD20241126005", "重复记录是 GD20241126005", dup && dup.orderId);
  ok(dup && dup.duplicateGroup.ledCount === 2, "重复组记录台账出现 2 次", dup && dup.duplicateGroup);

  // 面板按 kind 分组计数，kind 丢了界面上就会少一类（曾经真的少过「多录」）
  ok(res.diffs.every((d) => d.kind), "每条差异都带 kind", res.diffs.map((d) => [d.type, d.kind]));
  ok(
    res.diffs.every((d) => d.type !== "field_error" || d.ruleNote),
    "字段错误都写了判定规则（用户要知道凭什么判的）",
    res.diffs.filter((d) => d.type === "field_error").map((d) => [d.field.name, d.ruleNote])
  );
  // 多录/漏录的"这是哪一条"必须用编号，不能用第一个内容列（会变成电话号码）
  ok(
    res.diffs.filter((d) => d.type === "extra_in_ledger").every((d) => /^GD/.test(d.orderId)),
    "多录标题用的是台账编号",
    res.diffs.filter((d) => d.type === "extra_in_ledger").map((d) => d.orderId)
  );

  console.log("\n[6] 不按行号匹配");
  // 台账第一行（Excel 第 4 行）是 001，网页第一条也是 001；
  // 把台账顺序整体打乱，结果必须一模一样 —— 按行号才对的话这里会全错。
  const shuffled = Object.assign({}, led, {
    records: led.records.slice().sort((a, b) => String(a.cells[0]).localeCompare(String(b.cells[0]))),
  });
  const res2 = engine.run({
    records: webRecords(),
    sysCols,
    ledModel: shuffled,
    mapping: map,
    opts: { deferMissing: false },
  });
  ok(
    res2.stats.missingInLedger === res.stats.missingInLedger &&
      res2.stats.extraInLedger === res.stats.extraInLedger &&
      res2.stats.fieldError === res.stats.fieldError &&
      res2.stats.matchedCount === res.stats.matchedCount,
    "台账行序打乱后结果不变",
    [res2.stats, res.stats]
  );

  console.log("\n[7] 未翻完时不下「忘删」结论");
  const res3 = engine.run({
    records: webRecords(),
    sysCols,
    ledModel: led,
    mapping: map,
    opts: { deferMissing: true },
  });
  ok(res3.stats.extraInLedger === 0, "暂不判多录", res3.stats.extraInLedger);
  ok(res3.stats.pendingMissingInSystem === 2, "记为待确认 2 条", res3.stats.pendingMissingInSystem);

  console.log("\n[8] 比较规则（金额 / 日期 / 编号 / 电话 / 文本）");
  const R = GD.rules.compare;
  const eq = (a, b, t, o) => R(a, b, t, o).equal;
  ok(eq("1,200", "1200.00", "number"), "1,200 = 1200.00");
  ok(eq("¥1,200.00", "1200", "number"), "¥1,200.00 = 1200");
  ok(eq("1347.78亿", "134778000000", "number"), "1347.78亿 = 134778000000");
  ok(!eq("1200", "1201", "number"), "1200 ≠ 1201");
  ok(eq("6.45%", "0.0645", "number"), "6.45% = 0.0645");
  ok(!eq("6.45%", "6.45", "number"), "6.45% ≠ 6.45");
  ok(eq("2026/11/1", "2026-11-01", "date"), "2026/11/1 = 2026-11-01");
  ok(!eq("2026-11-01", "2026-11-02", "date"), "不同日期不相等");
  ok(eq("2026-11-01 10:30", "2026-11-01", "date"), "一边没写时间，只比日期");
  ok(!eq("2026-11-01 10:30", "2026-11-01 11:30", "date"), "两边都有时间就比时间");
  ok(eq("gd20241126001", "GD20241126001", "code"), "编号忽略大小写");
  ok(!eq("GD-2024-001", "GD2024-001", "code"), "编号不忽略连接符");
  ok(!eq("001", "1", "code"), "001 与 1 是两个编号");
  ok(eq("138-1234-5678", "13812345678", "phone"), "电话忽略分隔符");
  ok(eq("+8613812345678", "13812345678", "phone"), "电话忽略 +86");
  ok(!eq("生产部", "生产一部", "short"), "生产部 ≠ 生产一部");
  ok(eq("已办结。", "已办结", "short"), "尾部句号不影响");
  ok(eq("办理中", "处理中", "short", { statusLike: true }), "状态按语义等价");
  ok(!eq("办理中", "处理中", "short"), "非状态列不做语义等价");
  const longA = R(
    "村道排水沟堵塞影响出行，请尽快疏通",
    "村道排水沟堵塞影响出行，请尽快安排疏通",
    "long"
  );
  ok(longA.equal && longA.how === "fuzzy", "长文本允许措辞差异，但记为 fuzzy 不是 exact", longA);
  const oneEmpty = R("待处理", "", "short");
  ok(!oneEmpty.equal && oneEmpty.needReview, "一边为空 → 差异且需复核", oneEmpty);

  console.log("\n[9] 映射保存与复用");
  const saved = mappingMod.serialize(map);
  ok(saved.fields.every((f) => f.sysName && typeof f.enabled === "boolean"), "保存下来的是列名与开关，不是列号");
  const reapplied = mappingMod.apply(saved, sysCols, led);
  ok(reapplied && mappingMod.keyFields(reapplied).length === 1, "同一张表能原样套用", reapplied && mappingMod.keyFields(reapplied));
  ok(
    reapplied && mappingMod.compareFields(reapplied).length === cmp.length,
    "套用后核对项数量不变",
    reapplied && mappingMod.compareFields(reapplied).length
  );

  // 台账列顺序变了（插入一列）：仍然按列名对上，不按列号
  const reordered = Object.assign({}, led, {
    columns: led.columns.map((c) => Object.assign({}, c, { ci: c.ci + 1 })),
    records: led.records.map((r) => Object.assign({}, r, { cells: [""].concat(r.cells) })),
  });
  const reMap = mappingMod.apply(saved, sysCols, reordered);
  const rePhone = reMap && reMap.fields.find((f) => f.sysName === "来电号码");
  ok(rePhone && rePhone.ledCi === 2, "台账插入一列后仍对上「来电号码」", rePhone && rePhone.ledCi);

  // 换了另一张表（列名全不同）：不套用
  const other = Object.assign({}, led, {
    columns: led.columns.map((c) => Object.assign({}, c, { name: "别表" + c.ci })),
  });
  ok(mappingMod.apply(saved, sysCols, other) === null, "换了表就不套用旧映射");

  const toggled = mappingMod.infer(sysCols, led, { sysKeyCi: 0, ledKeyCi: 0 });
  mappingMod.toggle(toggled, 2, false);
  ok(mappingMod.compareFields(toggled).length === cmp.length - 1, "取消勾选后少比一项");
  mappingMod.toggle(toggled, 2, true);
  mappingMod.setPair(toggled, 3, 5, led); // 承办单位 改指到 金额
  const moved = toggled.fields.find((f) => f.sysName === "承办单位");
  const oldOwner = toggled.fields.find((f) => f.ledName === "承办人");
  ok(moved.ledName === "金额（元）", "改映射后指向新列", moved.ledName);
  ok(!oldOwner, "原来那一列被腾出来，不会一列两用", oldOwner && oldOwner.sysName);

  const noKey = mappingMod.infer(sysCols, led, { sysKeyCi: 0, ledKeyCi: 0 });
  mappingMod.setKey(noKey, 0, false);
  ok(mappingMod.validate(noKey, led).errors.length === 1, "没有匹配字段时校验报错");

  console.log("\n[10] 匹配：联合键 / 重复 / 不硬配");
  const rec = (cells) => ({ cells, orderId: cells[0] });
  const keyPairs2 = [
    { sysCi: 0, ledCi: 0, type: "short" },
    { sysCi: 1, ledCi: 1, type: "date" },
  ];
  const cmpPairs2 = [{ sysCi: 2, ledCi: 2, type: "number" }];
  const mt = (system, ledger) => GD.match.run({ system, ledger, keyPairs: keyPairs2, comparePairs: cmpPairs2 });

  const m1 = mt(
    [rec(["张三", "2026-11-01", "100"]), rec(["李四", "2026-11-02", "200"])],
    [rec(["李四", "2026/11/2", "200"]), rec(["张三", "2026年11月1日", "100"])]
  );
  ok(m1.pairs.length === 2 && m1.unmatchedSys.length === 0, "两列联合匹配，顺序打乱也能对上", m1.stats);
  ok(m1.pairs.every((p) => p.sys.cells[0] === p.led.cells[0]), "没有配错人");

  const m2 = mt(
    [rec(["张三", "2026-11-01", "100"])],
    [rec(["张三", "2026-11-01", "100"]), rec(["张三", "2026-11-01", "100"])]
  );
  ok(m2.duplicates.length === 1 && m2.duplicates[0].ledCount === 2, "联合键重复 → 重复组", m2.duplicates);

  const m3 = mt(
    [rec(["GD001", "2026-11-01", "100"])],
    [rec(["GD002", "2026-11-01", "100"])]
  );
  ok(m3.pairs.length === 0, "编号差一位绝不硬配", m3.pairs);
  ok(m3.unmatchedSys.length === 1 && m3.unmatchedLed.length === 1, "两边各留一条待处理");
  ok(m3.suspects.length === 1 && m3.suspects[0].score >= 0.6, "但仍提示「可能就是它」", m3.suspects.map((s) => [s.same, s.total]));

  const m4 = mt([rec(["", "2026-11-01", "100"])], [rec(["张三", "2026-11-01", "100"])]);
  ok(m4.unmatchedSys.length === 1 && m4.unmatchedSys[0].reason.indexOf("空") >= 0, "匹配字段为空 → 不参与匹配，说明原因", m4.unmatchedSys[0].reason);

  const m5 = GD.match.run({ system: [rec(["A"])], ledger: [rec(["A"])], keyPairs: [], comparePairs: cmpPairs2 });
  ok(m5.noKey && m5.unmatchedSys.length === 1, "没有指定匹配字段时不猜，直接报缺少匹配依据");

  console.log("\n[11] 导出报告");
  const sheets = GD.report.buildSheets(res, { ledgerName: "台账_S5.xlsx" });
  const names = sheets.map((x) => x.name);
  ok(names[0] === "汇总", "第一张是汇总");
  ok(names.indexOf("字段错误") >= 0, "有「字段错误」分表", names);
  ok(names.indexOf("漏录-该补录") >= 0, "有「漏录」分表", names);
  ok(names.indexOf("多录-该删除") >= 0, "有「多录」分表", names);
  ok(names.indexOf("重复记录") >= 0, "有「重复记录」分表", names);
  ok(names.indexOf("需人工复核") >= 0, "有「需人工复核」分表", names);
  ok(names.indexOf("字段映射") >= 0, "有「字段映射」分表", names);
  const fs2 = sheets.find((x) => x.name === "字段错误");
  ok(fs2.rows[0].join(",") === "编号,差异字段,网页值,台账值,判定规则,需复核,网页来源,台账位置,处理建议",
    "字段错误表头与需求一致", fs2.rows[0]);
  const stRow = fs2.rows.find((r) => r[1] === "状态");
  ok(stRow && stRow[2] === "待处理" && stRow[3] === "已提交", "报告里网页值与台账值分列", stRow);
  const sumRows = sheets[0].rows.map((r) => r.join(""));
  ok(sumRows.some((t) => t.indexOf("Excel 漏录") >= 0 && t.indexOf("1 条") >= 0), "汇总里写明漏录 1 条");

  console.log(`\n结果：${pass} 项通过，${fail} 项失败\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});

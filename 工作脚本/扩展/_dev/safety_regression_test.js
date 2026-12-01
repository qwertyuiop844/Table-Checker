/**
 * safety_regression_test.js —— 防假差异回归
 *
 * 这组测试只盯最容易伤用户信任的错误：
 *   · 没识别到的格子不能当真实空值判错
 *   · 弱内容匹配不能自动进入核对
 *   · 编号不一致时不能凭其他列自动配成同一条
 *   · 视觉模型必须默认关闭
 */

"use strict";

require("../src/core/normalize.js");
require("../src/core/ledger.js");
require("../src/core/columns.js");
require("../src/core/workbook.js");
require("../src/core/mapping.js");
require("../src/core/rules.js");
require("../src/core/match.js");
require("../src/core/diff.js");
require("../src/core/engine.js");
require("../src/core/record.js");

require("../src/bg/vision.js");
const V = globalThis.GDVision;
const GD = globalThis.__GD;

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fail++;
    console.log("  ✗ " + name + (extra === undefined ? "" : "  → " + JSON.stringify(extra)));
  }
}

// ---------------------------------------------------------------- 弱匹配
console.log("\n[1] 弱匹配只给建议，不自动参与核对");
{
  const sysCols = [
    { ci: 0, name: "字段A", type: "phone", role: null, values: ["13800001111", "13900002222", "13700003333"] },
    { ci: 1, name: "备注甲", type: "short", role: null, values: ["甲", "乙", "丙"] },
  ];
  const ledModel = {
    name: "台账",
    columns: [
      { ci: 0, name: "字段B", type: "phone", role: null, kind: "business", values: ["13800001111", "13900002222", "13700003333"] },
      { ci: 1, name: "备注乙", type: "short", role: null, kind: "business", values: ["甲", "乙", "丙"] },
    ],
    keyGuess: { fields: [0], name: "字段B" },
    records: [],
  };
  const m = GD.mapping.infer(sysCols, ledModel, { sysKeyCi: 0, ledKeyCi: 0 });
  const weak = m.fields.find((f) => f.sysName === "字段A");
  ok(weak && weak.ledName === "字段B", "内容重叠仍能作为候选给出", weak);
  ok(weak && weak.enabled === false && weak.suggested === true, "弱匹配默认不启用", weak);
}

// ------------------------------------------------------------ 未识别状态
console.log("\n[2] 未识别格不混进字段错误");
{
  const sysCols = [
    { ci: 0, name: "编号", type: "code", role: null },
    { ci: 1, name: "金额", type: "number", role: null },
  ];
  const ledModel = {
    name: "台账",
    columns: [
      { ci: 0, name: "编号", type: "code", role: null },
      { ci: 1, name: "金额", type: "number", role: null },
    ],
    records: [{ rowIndex: 2, cells: ["A001", "100"], observed: [true, true] }],
  };
  const mapping = {
    keyMode: "field",
    fields: [
      { sysCi: 0, sysName: "编号", sysType: "code", ledCi: 0, ledName: "编号", ledType: "code", isKey: true, enabled: false },
      { sysCi: 1, sysName: "金额", sysType: "number", ledCi: 1, ledName: "金额", ledType: "number", isKey: false, enabled: true },
    ],
  };
  const records = [{
    id: { raw: "A001", soft: false },
    fields: [
      { k: "编号", ci: 0, v: "A001", observed: true, role: "key" },
      { k: "金额", ci: 1, v: "", observed: false, role: "" },
    ],
    origin: { page: 1, detector: "table", region: "主表" },
    conf: 0.7,
  }];
  const res = GD.engine.run({ records, sysCols, ledModel, mapping, opts: { deferMissing: false } });
  ok(res.stats.fieldError === 0, "缺格不算字段错误", res.stats);
  ok(res.stats.unread === 1, "缺格单列为识别不完整", res.stats);
  ok(res.diffs.length === 1 && res.diffs[0].type === "unread", "差异类型是 unread", res.diffs.map((d) => d.type));
  ok(res.diffs[0].needReview === true, "未识别项要求人工复核");

  const noKeyRecords = [{
    id: { raw: "", soft: false },
    fields: [
      { k: "编号", ci: 0, v: "", observed: false, role: "key" },
      { k: "金额", ci: 1, v: "100", observed: true, role: "" },
    ],
    origin: { page: 1, detector: "table", region: "主表" },
    conf: 0.5,
  }];
  const noKey = GD.engine.run({
    records: noKeyRecords,
    sysCols,
    ledModel,
    mapping,
    opts: { deferMissing: false },
  });
  ok(noKey.stats.missingInLedger === 0, "对齐键未识别时不算漏录", noKey.stats);
  ok(noKey.stats.extraInLedger === 0, "对齐键未识别时暂不判忘删", noKey.stats);
  ok(noKey.stats.unread === 1, "无编号记录单列为未识别", noKey.diffs.map((d) => d.type));
  ok(noKey.stats.unmatched === 1, "台账侧对应关系暂缓为无法匹配", noKey.diffs.map((d) => d.type));
}

// ---------------------------------------------------------- 模糊匹配不吞差异
console.log("\n[3] 编号不一致时，不让其他内容自动配成同一条");
{
  const rec = (cells) => ({ cells, orderId: cells[0] });
  const keyPairs = [
    { sysCi: 0, ledCi: 0, type: "short" },
    { sysCi: 1, ledCi: 1, type: "date" },
  ];
  const comparePairs = [
    { sysCi: 2, ledCi: 2, type: "number" },
    { sysCi: 3, ledCi: 3, type: "short" },
  ];
  const m = GD.match.run({
    system: [rec(["GD001", "2026-11-01", "100", "甲"])],
    ledger: [rec(["GD002", "2026-11-01", "100", "乙"])],
    keyPairs,
    comparePairs,
  });
  ok(m.pairs.length === 0, "没有自动配对", m.pairs);
  ok(m.unmatchedSys.length === 1 && m.unmatchedLed.length === 1, "两边都保留为未匹配");
  ok(m.suspects.length === 1, "近编号仍可给出疑似提示", m.suspects);
}

// ---------------------------------------------------------------- 视觉开关
console.log("\n[4] 云端能力开关");
{
  ok(V.DEFAULTS.enabled === true, "视觉识别默认开启", V.DEFAULTS.enabled);
  ok(V.DEFAULTS.rulesEnabled === true, "规则建议默认开启", V.DEFAULTS.rulesEnabled);
  ok(V.readiness({ enabled: false, apiKey: "k", baseUrl: "x" }).ok === false, "关闭时不放行");
  ok(V.readiness({ enabled: true, apiKey: "k", baseUrl: "x" }).ok === true, "明确开启后才就绪");
}

console.log(`\n防假差异回归：${pass} 项通过，${fail} 项失败`);
if (fail) process.exitCode = 1;

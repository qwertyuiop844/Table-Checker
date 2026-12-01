"use strict";

require("../src/core/normalize.js");
require("../src/core/ledger.js");
require("../src/core/columns.js");
require("../src/core/mapping.js");
require("../src/core/rules.js");
require("../src/core/match.js");
require("../src/core/diff.js");
require("../src/core/formula.js");
require("../src/core/engine.js");
require("../src/core/report.js");

const GD = globalThis.__GD;
let pass = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fails.push(name + (extra === undefined ? "" : "  → " + JSON.stringify(extra)));
    console.log("  ✗ " + name + (extra === undefined ? "" : "  → " + JSON.stringify(extra)));
  }
}

console.log("\n[1] 受控公式解析与计算");
{
  const ast = GD.formula.parse("{体重} / ({身高} / 100) ^ 2");
  const v = GD.formula.evaluateAst(ast, { 体重: 70, 身高: 175 });
  ok("BMI 公式计算正确", Math.abs(v - 22.857142857) < 1e-8, v);
  const rounded = GD.formula.evaluateAst(GD.formula.parse("round({体重} / ({身高}/100)^2, 2)"), { 体重: 70, 身高: 175 });
  ok("round 保留两位", rounded === 22.86, rounded);
  ok("abs / min / max 可用", GD.formula.evaluateAst(GD.formula.parse("max(abs(-3), min(2, 5))"), {}) === 3);
}

console.log("\n[2] 不执行任意脚本");
{
  ok("拒绝未知函数", (() => {
    try { GD.formula.parse("fetch({编号})"); return false; } catch (_) { return true; }
  })());
  ok("拒绝未知字符", (() => {
    try { GD.formula.parse("{体重};alert(1)"); return false; } catch (_) { return true; }
  })());
}

console.log("\n[3] 规则校验与台账计算");
{
  const model = {
    name: "体检",
    columns: [
      { ci: 0, name: "编号", type: "code" },
      { ci: 1, name: "身高", type: "number" },
      { ci: 2, name: "体重", type: "number" },
      { ci: 3, name: "BMI", type: "number" },
    ],
  };
  const rule = {
    action: "derived",
    target: "BMI",
    expression: "round({体重} / ({身高}/100)^2, 2)",
    rounding: 2,
    tolerance: 0.01,
    enabled: true,
  };
  const valid = GD.formula.validateRule(rule, model);
  ok("合法规则通过校验", valid.ok, valid.errors);

  const self = GD.formula.validateRule({ action: "derived", target: "BMI", expression: "{BMI}+1" }, model);
  ok("禁止公式引用目标列自身", !self.ok, self.errors);

  const missing = GD.formula.validateRule({ action: "derived", target: "BMI", expression: "{不存在}+1" }, model);
  ok("禁止引用不存在字段", !missing.ok, missing.errors);

  const ledger = [
    { rowIndex: 2, cells: ["A1", "175", "70", "22.86"] },
    { rowIndex: 3, cells: ["A2", "160", "55", "20.00"] },
  ];
  const checked = GD.formula.checkRules(ledger, model, [rule]);
  ok("公式校验行数正确", checked.checks === 2, checked.checks);
  ok("只报保存值确实算错的行", checked.diffs.length === 1 && checked.diffs[0].ledgerOrder.rowIndex === 3, checked.diffs);
  ok("差异给出保存值与计算值", checked.diffs[0].ledgerValue === "20.00" && checked.diffs[0].computedValue === "21.48", checked.diffs[0]);
}

console.log("\n[4] 忽略规则不计算");
{
  const model = { name: "x", columns: [{ ci: 0, name: "备注", type: "short" }] };
  const checked = GD.formula.checkRules([], model, [{ action: "ignore", target: "备注", enabled: true }]);
  ok("忽略规则没有差异", checked.diffs.length === 0 && checked.checks === 0);
}

console.log("\n[5] 单边列规则可保存复用");
{
  const sysCols = [
    { ci: 0, name: "编号", type: "code", role: null, values: ["A1"] },
    { ci: 1, name: "身高", type: "number", role: null, values: ["175"] },
    { ci: 2, name: "体重", type: "number", role: null, values: ["70"] },
  ];
  const ledModel = {
    name: "体检",
    keyGuess: { fields: [0], name: "编号" },
    records: [],
    columns: [
      { ci: 0, name: "编号", type: "code", role: null, kind: "business", values: ["A1"] },
      { ci: 1, name: "身高", type: "number", role: null, kind: "business", values: ["175"] },
      { ci: 2, name: "体重", type: "number", role: null, kind: "business", values: ["70"] },
      { ci: 3, name: "BMI", type: "number", role: null, kind: "business", values: ["22.86"] },
    ],
  };
  const m = GD.mapping.infer(sysCols, ledModel, { sysKeyCi: 0, ledKeyCi: 0 });
  const before = GD.mapping.orphanColumns(m, ledModel);
  ok("BMI 先被识别为单边列", before.length === 1 && before[0].name === "BMI", before);
  GD.mapping.setRule(m, { action: "derived", target: "BMI", expression: "{体重}/({身高}/100)^2", side: "ledger", enabled: true });
  ok("配置规则后不再是待处理单边列", GD.mapping.orphanColumns(m, ledModel).length === 0);
  const saved = GD.mapping.serialize(m);
  const applied = GD.mapping.apply(saved, sysCols, ledModel);
  ok("规则随映射保存并恢复", applied && applied.rules.length === 1 && applied.rules[0].target === "BMI", applied && applied.rules);
}

console.log("\n[6] 派生规则接入核对引擎");
{
  const sysCols = [
    { ci: 0, name: "编号", type: "code", role: null },
    { ci: 1, name: "身高", type: "number", role: null },
    { ci: 2, name: "体重", type: "number", role: null },
  ];
  const ledModel = {
    name: "体检",
    columns: [
      { ci: 0, name: "编号", type: "code", role: null },
      { ci: 1, name: "身高", type: "number", role: null },
      { ci: 2, name: "体重", type: "number", role: null },
      { ci: 3, name: "BMI", type: "number", role: null },
    ],
    records: [{ rowIndex: 2, cells: ["A1", "160", "55", "20.00"], display: ["A1", "160", "55", "20.00"] }],
  };
  const mapping = {
    keyMode: "field",
    fields: [
      { sysCi: 0, sysName: "编号", sysType: "code", ledCi: 0, ledName: "编号", ledType: "code", isKey: true, enabled: false },
      { sysCi: 1, sysName: "身高", sysType: "number", ledCi: 1, ledName: "身高", ledType: "number", enabled: true },
      { sysCi: 2, sysName: "体重", sysType: "number", ledCi: 2, ledName: "体重", ledType: "number", enabled: true },
    ],
    rules: [{
      action: "derived",
      target: "BMI",
      side: "ledger",
      expression: "round({体重}/({身高}/100)^2,2)",
      tolerance: 0.01,
      enabled: true,
    }],
  };
  const records = [{
    id: { raw: "A1", soft: false },
    fields: [
      { k: "编号", ci: 0, v: "A1", observed: true, role: "key" },
      { k: "身高", ci: 1, v: "160", observed: true },
      { k: "体重", ci: 2, v: "55", observed: true },
    ],
    origin: { page: 1, detector: "table" },
    conf: 1,
  }];
  const res = GD.engine.run({ records, sysCols, ledModel, mapping, opts: { deferMissing: false } });
  ok("引擎统计派生公式差异", res.stats.derivedError === 1, res.stats);
  ok("派生差异类型正确", res.diffs.some((d) => d.type === "derived_error"), res.diffs.map((d) => d.type));
  const sheets = GD.report.buildSheets(res, { ledgerName: "体检.xlsx" });
  ok("报告包含公式校验分表", sheets.some((s) => s.name === "公式校验"), sheets.map((s) => s.name));
  const mapSheet = sheets.find((s) => s.name === "字段映射");
  ok("字段映射报告记录派生规则", mapSheet && mapSheet.rows.some((r) => String(r[1] || "").includes("BMI") && String(r[4] || "").includes("派生公式")), mapSheet && mapSheet.rows);
}

console.log(`\n公式规则：${pass} 项通过，${fails.length} 项失败`);
if (fails.length) process.exitCode = 1;

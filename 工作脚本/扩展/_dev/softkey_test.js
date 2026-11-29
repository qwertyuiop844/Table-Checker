/**
 * softkey_test.js —— 没有唯一列的表怎么对齐
 *
 * 起因：用户截图里一条提示「只认出 1 个列名（说明）… 找不到可以用来对齐的列」，
 * 而那张表（vxe-table toolbar API：属性 | 说明 | 类型 | 可选值 | 默认值 | 兼容性）
 * 第一列 size / loading 在 Props、Events、Slots 各段各出现一次，单看哪一列都不唯一。
 *
 * 旧逻辑在这种情况下直接返回 0 条 —— 面板一片空白。
 * 现在分四层：单列 → 复合键 → 名称列（重复自动编号）→ 行序。
 *
 * 用法：node softkey_test.js
 */

"use strict";

const assert = require("assert");
const path = require("path");
const fs = require("fs");

require("../src/core/normalize.js");
const ledger = require("../src/core/ledger.js");
const xlsx = require("../src/core/xlsx.js");
const reconcile = require("../src/core/reconcile.js");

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

// ---------------------------------------------------------------- 1. 分层判据
console.log("\n[1] 键推断的四层");

{
  // 标准表：单列唯一 → 第一/二层
  const r = ledger.parseRows(
    [
      ["参数", "类型", "默认值", "说明"],
      ["modelValue", "boolean", "false", "绑定值"],
      ["disabled", "boolean", "false", "是否禁用"],
      ["size", "string", "—", "尺寸"],
    ],
    { source: "system" }
  );
  ok("单列唯一时仍用那一列", r.keyColumnName === "参数" && !r.softKey, r.keyColumnName);
  ok("读到 3 条", r.orders.length === 3, r.orders.length);
}

{
  // 首列重复、但拼起来唯一 → 第三层复合键
  const r = ledger.parseRows(
    [
      ["参数", "类型", "说明"],
      ["size", "string", "尺寸1"],
      ["size", "number", "尺寸2"],
      ["loading", "string", "尺寸1"],
    ],
    { source: "system" }
  );
  ok("单列都重复时拼复合键", Array.isArray(r.keyCols) && r.keyCols.length > 1, JSON.stringify(r.keyCols));
  ok("复合键读满 3 条", r.orders.length === 3, r.orders.length);
  ok(
    "复合键不做归一化，两段原值拼在一起",
    r.orders[0].orderId.includes("size"),
    r.orders[0].orderId
  );
}

{
  // 第一列很像名字但重复严重 → 名称列 + 自动编号
  const rows = [["属性", "说明", "类型"]];
  for (let i = 0; i < 4; i++) rows.push(["size", "尺寸", "string"]);
  rows.push(["icon", "图标", "string"]);
  rows.push(["name", "名称", "string"]);
  const r = ledger.parseRows(rows, { source: "system" });
  ok("落到「属性」这一列", r.keyColumnName === "属性", r.keyColumnName);
  ok("标记为软键", r.softKey === true);
  ok(
    "重复的自动编号",
    r.orders.filter((o) => /#\d+$/.test(o.orderId)).length === 3,
    r.orders.map((o) => o.orderId).join(",")
  );
  ok("第一条仍是原名", r.orders[0].orderId === "size", r.orders[0].orderId);
}

{
  // 所有列都是长文本且高度重复 → 行序兜底
  const long = "这是一段很长很长的说明文字，长度肯定超过二十个字了吧";
  const note = "同样很长很长的备注文字，长度也超过二十个字了";
  const r = ledger.parseRows(
    [
      ["说明", "备注"],
      [long, note],
      [long, note],
      [long, note],
    ],
    { source: "system" }
  );
  ok("实在没辙才用行序", r.rowOrder === true, JSON.stringify(r.keyCols));
  ok("行序也把 3 条读出来（不再是 0 条）", r.orders.length === 3, r.orders.length);
}

// ------------------------------------------------- 2. 软键不能被工单号规则改坏
console.log("\n[2] 软键不做工单号归一化");

{
  const r = ledger.parseRows(
    [
      ["属性", "说明", "类型"],
      ["class-name", "类名", "string"],
      ["classname", "类名", "string"],
      ["class-name", "类名", "string"],
    ],
    { source: "system" }
  );
  const ids = r.orders.map((o) => o.orderId);
  ok("class-name 保持原样（不大写、不去连字符）", ids[0] === "class-name", ids[0]);
  ok("classname 与 class-name 是两个键", ids[0] !== ids[1], ids.join(","));
  ok("同名的第二条加 #2", ids[2] === "class-name#2", ids[2]);
}

{
  // 两边同一份数据 → 必须 0 差异
  const rows = [
    ["属性", "说明", "类型"],
    ["class-name", "类名", "string"],
    ["classname", "另一个", "string"],
    ["size", "尺寸", "string"],
    ["size", "尺寸2", "number"],
  ];
  const a = ledger.parseRows(rows, { source: "system" });
  const b = ledger.parseRows(rows, { source: "ledger" });
  const r = reconcile.reconcile(a.orders, b.orders, { deferMissingInSystem: false });
  ok("同一份软键表自比：0 差异", r.diffs.length === 0, JSON.stringify(r.stats));
  ok("298 类场景的全部记录都配上", r.stats.matchedCount === a.orders.length, r.stats.matchedCount);
}

// ------------------------------------------------------------ 3. 真实文件回归
// xlsx.read 是 async，这一段放在 IIFE 里，跑完再汇总。
(async () => {
  console.log("\n[3] 用户那份 toolbar API 真表");
  const p = path.resolve(__dirname, "../../../生成产物/示例数据/toolbar API.xlsx");
  if (!fs.existsSync(p)) {
    console.log("  · 跳过（文件不在）");
  } else {
    const buf = fs.readFileSync(p);
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    const { sheets } = await xlsx.read(ab);
    const r = ledger.parseRows(sheets[0].rows, { source: "ledger" });
    ok("298 行全部读入", r.orders.length === 298, r.orders.length);
    ok("键是「属性」而不是行序", r.keyColumnName === "属性" && !r.rowOrder, r.keyColumnName);
    ok("是软键", r.softKey === true);

    const a = ledger.parseRows(sheets[0].rows, { source: "system" });
    const rr = reconcile.reconcile(a.orders, r.orders, { deferMissingInSystem: false });
    ok("自比 0 差异", rr.diffs.length === 0, JSON.stringify(rr.stats));
  }

  console.log(`\n${process.exitCode ? "✗ 有用例失败" : "✓"} 软键对齐 ${pass} 项`);
})();

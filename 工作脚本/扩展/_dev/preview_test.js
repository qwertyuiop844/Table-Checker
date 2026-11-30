/**
 * preview_test.js —— 采集预览的状态规则
 *
 * 预览层里出错，后果比别处更难受：
 *   覆盖错 → 用户改了半小时的字段被一次重扫冲掉；
 *   删错   → 用户删掉的行下一页又冒出来；
 *   确认错 → 没采集完就放行去核对，报出一片假"漏录"。
 * 所以这里把每条规则单独钉住，而不是只跑一遍"能编辑"就算过。
 */

"use strict";

const path = require("path");
const assert = require("assert");

require(path.resolve(__dirname, "../src/core/normalize.js"));
const record = require(path.resolve(__dirname, "../src/core/record.js"));
const identity = require(path.resolve(__dirname, "../src/core/identity.js"));
const preview = require(path.resolve(__dirname, "../src/core/preview.js"));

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

/** 造一条 UDR，字段按顺序，rid 可指定 */
function makeRec(rid, values, opts) {
  const o = opts || {};
  const headers = o.headers || ["工单编号", "事项", "状态"];
  const fields = values.map((v, i) => ({
    k: headers[i] || `列${i + 1}`,
    ci: i,
    v: String(v),
    raw: String(v),
    role: i === 0 ? "key" : "",
  }));
  return {
    rid,
    seq: 0,
    fields,
    id: { raw: String(values[0] || ""), soft: !!o.soft },
    extras: {},
    origin: {
      detector: o.detector || "table",
      source: "system",
      path: o.path || "div:0>table:0",
      region: o.region || "主表",
      page: o.page || 1,
      scan: 1,
      row: o.row || 1,
      url: "http://127.0.0.1:8765/mock.html",
      at: 1,
    },
    conf: typeof o.conf === "number" ? o.conf : 1,
    review: !!o.review,
    state: "observed",
    pinned: false,
    dup: null,
    note: "",
  };
}

// ---------------------------------------------------------------- 1. 累积
console.log("\n[1] 累积与去重");
{
  const pv = preview.create();
  const r1 = preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已办结"])], { page: 1 });
  ok("首次合并 added=1", r1.added === 1 && r1.updated === 0, r1);
  ok("总数为 1", preview.stats(pv).active === 1);

  // 同一 rid 重扫：值被更新，不新增
  const r2 = preview.upsert(pv, [makeRec("r1", ["A1", "事项一（改）", "已办结"])], { page: 1 });
  ok("同 rid 重扫不新增", r2.added === 0 && preview.stats(pv).total === 1, r2);
  ok("同 rid 重扫覆盖了值", pv.records[0].fields[1].v === "事项一（改）");

  // 新页新 rid：追加
  const r3 = preview.upsert(pv, [
    makeRec("r2", ["A2", "事项二", "已提交"], { page: 2 }),
    makeRec("r3", ["A3", "事项三", "已提交"], { page: 2 }),
  ], { page: 2 });
  ok("翻页后新增 2 条", r3.added === 2 && preview.stats(pv).active === 3, r3);
  ok("页数记为 2", preview.stats(pv).pages === 2, preview.stats(pv).pages);

  // 页面重绘一次就把 revision 顶上去的话，用户刚确认完又得确认，永远点不完
  const revBefore = pv.revision;
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一（改）", "已办结"])], { page: 1 });
  ok("内容没变的重扫不动 revision", pv.revision === revBefore, { before: revBefore, after: pv.revision });
  const rev2 = pv.revision;
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一（又改）", "已办结"])], { page: 1 });
  ok("内容真变了才动 revision", pv.revision === rev2 + 1, { before: rev2, after: pv.revision });
}

// ---------------------------------------------------------------- 2. 编辑
console.log("\n[2] 人工编辑");
{
  const pv = preview.create();
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已提交"])], { page: 1 });
  const before = pv.revision;

  const e = preview.editField(pv, "r1", 2, "已办结");
  ok("编辑成功", e.ok && e.changed, e);
  ok("值被改掉", pv.records[0].fields[2].v === "已办结");
  ok("打了 pinned", pv.records[0].pinned === true);
  ok("状态变 confirmed", pv.records[0].state === "confirmed", pv.records[0].state);
  ok("revision 增加", pv.revision > before);
  ok("原值留在 raw", pv.records[0].fields[2].raw === "已提交", pv.records[0].fields[2].raw);
  ok("字段标记 edited", pv.records[0].fields[2].edited === true);

  // 改成同样的值不算改动
  const same = preview.editField(pv, "r1", 2, "已办结");
  ok("值没变时 changed=false", same.ok && same.changed === false, same);

  // 改对齐键要同步 id.raw
  preview.editField(pv, "r1", 0, "A1-修正");
  ok("改对齐键同步 id.raw", pv.records[0].id.raw === "A1-修正", pv.records[0].id.raw);

  // 不存在的记录 / 字段
  ok("改不存在的记录返回失败", preview.editField(pv, "nope", 0, "x").ok === false);
  ok("改不存在的字段返回失败", preview.editField(pv, "r1", 99, "x").ok === false);
}

// ---------------------------------------------------------------- 3. 人工修改不被重采覆盖
console.log("\n[3] 重采不覆盖人工修改");
{
  const pv = preview.create();
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已提交"])], { page: 1 });
  preview.editField(pv, "r1", 2, "已办结");

  const again = preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已提交"])], { page: 1 });
  ok("重扫命中但保留人工值", pv.records[0].fields[2].v === "已办结", pv.records[0].fields[2].v);
  ok("kept 计为 1", again.kept === 1, again);
  ok("自动值留档到 auto", !!pv.records[0].auto && pv.records[0].auto.fields[2].v === "已提交");
  ok("冲突被报出来（内容不同）", again.conflicts.length === 1, again.conflicts);

  // 内容完全一致时不该报冲突
  const same = preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已办结"])], { page: 1 });
  ok("自动值与人工值一致时不报冲突", same.kept === 1 && same.conflicts.length === 0, same);

  ok("人工改过的记录不再被标成未确认", pv.records[0].state === "confirmed");
}

// ---------------------------------------------------------------- 4. 删除与撤销
console.log("\n[4] 删除与撤销");
{
  const pv = preview.create();
  preview.upsert(pv, [
    makeRec("r1", ["A1", "事项一", "已提交"]),
    makeRec("r2", ["A2", "事项二", "已提交"]),
  ], { page: 1 });

  preview.deleteRecord(pv, "r2");
  ok("删除后活动数减少", preview.stats(pv).active === 1 && preview.stats(pv).total === 2);
  ok("删除后变成已删数", preview.stats(pv).deleted === 1);
  ok("删除也打 pinned（重采不复活）", pv.records[1].pinned === true);
  ok("删除的数据还在（软删除）", pv.records[1].fields[0].v === "A2");

  // 重采不该把删掉的拉回来
  preview.upsert(pv, [makeRec("r2", ["A2", "事项二", "已提交"])], { page: 1 });
  ok("重采后仍是删除状态", pv.records[1].deleted === true && preview.stats(pv).active === 1);

  preview.restoreRecord(pv, "r2");
  ok("撤销删除后恢复", preview.stats(pv).active === 2);

  // 删除的记录不进核对
  preview.deleteRecord(pv, "r1");
  const orders = preview.toOrders(pv);
  ok("已删记录不进核对", orders.length === 1 && orders[0].orderId === "A2", orders.map((o) => o.orderId));
}

// ---------------------------------------------------------------- 5. 手工补录
console.log("\n[5] 手工补录");
{
  const pv = preview.create();
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已提交"])], { page: 1 });

  const add = preview.addManual(pv, {
    fields: [
      { k: "工单编号", v: "A9" },
      { k: "事项", v: "补的" },
      { k: "状态", v: "已办结" },
    ],
  });
  ok("补录成功", add.ok, add);
  ok("状态是 manual", add.record.state === "manual");
  ok("rid 以 m 开头", /^m\d+/.test(add.record.rid), add.record.rid);
  ok("置信度为 1", add.record.conf === 1);
  ok("来源区域是手工补录", add.record.origin.region === "手工补录");
  ok("对齐键取第一格", add.record.id.raw === "A9");
  ok("活动数变 2", preview.stats(pv).active === 2);
  ok("手工补录计数为 1", preview.stats(pv).manual === 1);
  ok("手工补录不算识别失败", preview.isSuspect(add.record) === false);

  // 对齐键为空要拒绝
  const bad = preview.addManual(pv, { fields: [{ k: "工单编号", v: "  " }, { k: "事项", v: "x" }] });
  ok("对齐键为空时拒绝补录", bad.ok === false, bad);
  ok("空字段时拒绝补录", preview.addManual(pv, { fields: [] }).ok === false);

  // 补录也能被重采保护
  preview.upsert(pv, [makeRec("m1", ["别的", "别的", "别的"])], { page: 1 });
  ok("手工记录不会被同 rid 的机器识别覆盖", add.record.fields[0].v === "A9");
}

// ---------------------------------------------------------------- 6. 重复标记
console.log("\n[6] 疑似重复");
{
  const pv = preview.create();
  preview.upsert(pv, [
    makeRec("r1", ["A1", "事项一", "已提交"]),
    makeRec("r2", ["A1", "事项一", "已提交"]),
    makeRec("r3", ["A2", "事项二", "已提交"]),
  ], { page: 1 });

  ok("内容相同的那条被标 dup", pv.records[1].dup === "r1", pv.records[1].dup);
  ok("第一条不标", pv.records[0].dup === null);
  ok("不同内容不标", pv.records[2].dup === null);
  ok("统计里重复数=1", preview.stats(pv).dup === 1);

  // 用户把第二条改掉，重复标记要消失
  preview.editField(pv, "r2", 2, "已办结");
  ok("改掉之后不再算重复", pv.records[1].dup === null && preview.stats(pv).dup === 0);

  // 全空行不参与重复判定
  const pv2 = preview.create();
  preview.upsert(pv2, [makeRec("e1", ["", "", ""]), makeRec("e2", ["", "", ""])], { page: 1 });
  ok("全空行不互相标重复", pv2.records[1].dup === null);
}

// ---------------------------------------------------------------- 7. 异常收集
console.log("\n[7] 采集异常");
{
  const pv = preview.create();
  const a1 = preview.addAnomaly(pv, "warn", "页面说共 137 条，当前累计 120 条，还差 17 条。", 3);
  ok("异常被记录", !!a1 && pv.anomalies.length === 1);
  ok("级别是 warn", a1.level === "warn");

  preview.addAnomaly(pv, "warn", "页面说共 137 条，当前累计 120 条，还差 17 条。", 4);
  ok("同一句话不重复记", pv.anomalies.length === 1);
  ok("但累计次数", pv.anomalies[0].hits === 2, pv.anomalies[0].hits);

  preview.addAnomaly(pv, "alarm", "页面共 13 页，已识别 3 页，还有 10 页没翻。", 3);
  ok("不同内容另记一条", pv.anomalies.length === 2);
  ok("alarm 计数为 1", preview.stats(pv).alarms === 1);

  const empty = preview.addAnomaly(pv, "warn", "   ", 1);
  ok("空文案不记", empty === null && pv.anomalies.length === 2);
}

// ---------------------------------------------------------------- 8. 确认门槛
console.log("\n[8] 确认门槛");
{
  const empty = preview.create();
  const r0 = preview.confirm(empty);
  ok("空预览不能确认", r0.ok === false, r0);
  ok("空预览的问题里有一条 block", preview.issues(empty).some((i) => i.level === "block"));

  const pv = preview.create();
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已提交"])], { page: 1 });
  ok("有记录时 canConfirm", preview.canConfirm(pv) === true);
  const r1 = preview.confirm(pv);
  ok("确认成功", r1.ok && pv.confirmed === true);
  ok("确认后不需要重确认", preview.needsReconfirm(pv) === false);

  // 确认后又改 → 需要重新确认
  preview.editField(pv, "r1", 2, "已办结");
  ok("改过之后需要重确认", preview.needsReconfirm(pv) === true);

  // 有失败记录只是 warn，不拦
  const pv2 = preview.create();
  preview.upsert(pv2, [makeRec("r1", ["", "事项一", "已提交"])], { page: 1 });
  const issues2 = preview.issues(pv2);
  ok("缺对齐键记为 warn 而不是 block", issues2.some((i) => i.level === "warn") &&
    !issues2.some((i) => i.level === "block"), issues2);
  ok("有 warn 仍然能确认", preview.canConfirm(pv2) === true);

  // 全删光 → block
  const pv3 = preview.create();
  preview.upsert(pv3, [makeRec("r1", ["A1", "事项一", "已提交"])], { page: 1 });
  preview.deleteRecord(pv3, "r1");
  ok("全删光不能确认", preview.canConfirm(pv3) === false);
}

// ---------------------------------------------------------------- 9. 重新采集
console.log("\n[9] 重新采集");
{
  const pv = preview.create();
  preview.upsert(pv, [
    makeRec("r1", ["A1", "事项一", "已提交"]),
    makeRec("r2", ["A2", "事项二", "已提交"]),
    makeRec("r3", ["A3", "事项三", "已提交"]),
  ], { page: 1 });
  preview.editField(pv, "r2", 2, "已办结");
  preview.addManual(pv, { fields: [{ k: "工单编号", v: "A9" }, { k: "事项", v: "补的" }] });
  preview.confirm(pv);
  preview.addAnomaly(pv, "warn", "还差 3 条", 1);

  const re = preview.recollect(pv);
  ok("保留了人工改的与手工补的", re.kept === 2, re);
  ok("丢掉了机器采的 2 条", re.dropped === 2, re);
  ok("保留的记录值没变", preview.find(pv, "r2").fields[2].v === "已办结");
  ok("手工补录还在", preview.stats(pv).manual === 1);
  ok("异常清单清空", pv.anomalies.length === 0);
  ok("页数归零", preview.stats(pv).pages === 0);
  ok("确认状态被清掉", pv.confirmed === false);

  // 重采后重新累积，被保护的那条仍然不被覆盖
  preview.upsert(pv, [
    makeRec("r2", ["A2", "事项二", "已提交"]),
    makeRec("r4", ["A4", "事项四", "已提交"]),
  ], { page: 1 });
  ok("重采后仍保留人工值", preview.find(pv, "r2").fields[2].v === "已办结");
  ok("重采后新记录正常加入", preview.stats(pv).active === 3, preview.stats(pv).active);
}

// ---------------------------------------------------------------- 10. 转 order
console.log("\n[10] 交给核对层的形状");
{
  const pv = preview.create();
  const rec = makeRec("r1", ["A1", "事项一", "已提交"], { row: 3, conf: 0.8 });
  rec.extras = { phone: "13800138000", status: "已提交" };
  preview.upsert(pv, [rec], { page: 2 });
  preview.addManual(pv, { fields: [{ k: "工单编号", v: "A9" }, { k: "事项", v: "补" }] });

  const orders = preview.toOrders(pv);
  ok("转出 2 条", orders.length === 2, orders.length);
  ok("orderId 正确", orders[0].orderId === "A1", orders[0].orderId);
  ok("cells 保序", orders[0].cells.join("|") === "A1|事项一|已提交", orders[0].cells);
  ok("rowIndex 带过去", orders[0].rowIndex === 3, orders[0].rowIndex);
  ok("source 是 system", orders[0].source === "system", orders[0].source);
  ok("confidence 带过去", orders[0].confidence === 0.8, orders[0].confidence);
  ok("extras 带过去", orders[0].phone === "13800138000" && orders[0].status === "已提交");
  ok("手工补录也在里面", orders[1].orderId === "A9");
}

// ---------------------------------------------------------------- 11. 表头与摘要
console.log("\n[11] 表头与摘要");
{
  const pv = preview.create();
  preview.upsert(pv, [makeRec("r1", ["A1", "事项一", "已提交"], { headers: ["工单编号", "事项", "状态"] })], { page: 1 });
  preview.upsert(pv, [makeRec("r2", ["A2", "金额", "备注"], { headers: ["工单编号", "金额", "备注"] })], { page: 2 });
  const names = preview.fieldNames(pv);
  ok("表头取并集（两页不同列名合并）", names.length === 5 && names[0] === "工单编号", names);
  ok("不重复", new Set(names).size === names.length);

  const d = preview.describe(pv);
  ok("摘要含条数与页数", /2 条/.test(d) && /2 页/.test(d), d);
  ok("空预览摘要可读", /还没有采集/.test(preview.describe(preview.create())));
}

console.log("\n----------------------------------------");
console.log(`通过 ${pass} 项，失败 ${fail} 项`);
if (fail) {
  console.error("PREVIEW_TEST_FAIL");
  process.exit(1);
}

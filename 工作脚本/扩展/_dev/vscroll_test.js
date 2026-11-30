/**
 * vscroll_test.js —— 滚动/翻页时记录的累积与身份
 *
 * 这一组盯的是一个真出过的事故：虚拟列表（只渲染可视行）滚动半屏时，
 * 新一屏的行号又从 1 开始，和上一屏撞同一个身份，于是先采到的记录被覆盖。
 * 表现为"滚过的地方白采了"，核对时全被当成「忘删」。
 *
 * 四种页面形态各跑一遍，要求：一条不丢、一条不重。
 */
"use strict";

const path = require("path");

require("../src/core/normalize.js");
require("../src/core/record.js");
require("../src/core/identity.js");
require("../src/core/preview.js");
const GD = globalThis.__GD;

let pass = 0;
let fail = 0;
function ok(cond, name, detail) {
  if (cond) {
    pass++;
    console.log("  ✓ " + name);
  } else {
    fail++;
    console.log("  ✗ " + name + (detail === undefined ? "" : "  →  " + JSON.stringify(detail)));
  }
}

const PATH = "table:0>tbody:0";

function screen(ids, pageNo) {
  const recs = ids.map((id, i) => ({
    rid: "",
    id: { raw: id, norm: id },
    fields: [
      { k: "工单编号", n: "工单编号", v: id },
      { k: "状态", n: "状态", v: "待处理" },
    ],
    origin: { row: i + 1, page: pageNo, path: PATH, source: "system" },
  }));
  GD.identity.assignRids(recs, { source: "system", path: PATH, page: pageNo });
  return recs;
}

/** 按真实流程跑：每屏先算页边界，再并入预览 */
function run(screens) {
  const pv = GD.preview.create({});
  let pageNo = 1;
  let prev = null;
  for (const ids of screens) {
    const b = GD.identity.pageBoundary(prev, { pagination: "", ids });
    if (b.isNew) pageNo++;
    prev = { pagination: "", ids: ids.map(String) };
    GD.preview.upsert(pv, screen(ids, pageNo), { page: pageNo });
  }
  const got = pv.records.map((r) => r.id.raw);
  const uniq = new Set(got);
  const all = screens.flat();
  return {
    total: got.length,
    uniq: uniq.size,
    lost: all.filter((id) => !uniq.has(id)),
    dup: [...new Set(got.filter((id, i) => got.indexOf(id) !== i))],
  };
}

console.log("\n[1] 点「下一页」：整页替换");
{
  const r = run([["A1", "A2", "A3"], ["A4", "A5", "A6"], ["A7", "A8", "A9"]]);
  ok(r.lost.length === 0, "一条不丢", r.lost);
  ok(r.dup.length === 0, "一条不重", r.dup);
  ok(r.uniq === 9, "9 条都在", r);
}

console.log("\n[2] 无限滚动：旧行留在 DOM 里往下追加");
{
  const r = run([
    ["B1", "B2", "B3"],
    ["B1", "B2", "B3", "B4", "B5", "B6"],
    ["B1", "B2", "B3", "B4", "B5", "B6", "B7"],
  ]);
  ok(r.lost.length === 0, "一条不丢", r.lost);
  ok(r.dup.length === 0, "一条不重", r.dup);
  ok(r.uniq === 7, "7 条都在", r);
}

console.log("\n[3] 虚拟列表：滚半屏（新屏还带着上一屏的尾部）");
{
  const r = run([["C1", "C2", "C3"], ["C3", "C4", "C5"], ["C5", "C6", "C7"]]);
  ok(r.lost.length === 0, "一条不丢（原来会丢 C1、C2）", r.lost);
  ok(r.dup.length === 0, "一条不重", r.dup);
  ok(r.uniq === 7, "去重后 7 条", r);
}

console.log("\n[4] 虚拟列表：整屏替换");
{
  const r = run([["D1", "D2", "D3"], ["D4", "D5", "D6"], ["D7", "D8", "D9"]]);
  ok(r.lost.length === 0, "一条不丢", r.lost);
  ok(r.dup.length === 0, "一条不重", r.dup);
  ok(r.uniq === 9, "9 条都在", r);
}

console.log("\n[5] 同一编号在同一屏出现两次：是两条记录，不能合成一条");
{
  const pv = GD.preview.create({});
  const recs = screen(["E1", "E1"], 1);
  ok(recs[0].rid !== recs[1].rid, "两条同编号记录身份不同", recs.map((r) => r.rid));
  const n = GD.identity.markDuplicates(recs);
  ok(n >= 1, "互相标记为重复录入", n);
  GD.preview.upsert(pv, recs, { page: 1 });
  ok(pv.records.length === 2, "预览里保留两条", pv.records.length);
}

console.log("\n[6] 内容更新（状态变了）仍算同一条，不新增");
{
  const pv = GD.preview.create({});
  const a = screen(["F1", "F2"], 1);
  GD.preview.upsert(pv, a, { page: 1 });
  const b = screen(["F1", "F2"], 1);
  b[0].fields[1].v = "已办结";
  GD.preview.upsert(pv, b, { page: 1 });
  ok(pv.records.length === 2, "还是 2 条", pv.records.length);
  const f1 = pv.records.find((r) => r.id.raw === "F1");
  ok(f1 && f1.fields[1].v === "已办结", "状态被更新", f1 && f1.fields[1].v);
}

console.log(`\n结果：${pass} 项通过，${fail} 项失败\n`);
process.exitCode = fail ? 1 : 0;

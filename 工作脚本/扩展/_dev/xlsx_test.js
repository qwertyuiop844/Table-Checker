/**
 * xlsx_test.js —— 验证手写的 xlsx 读取器
 *
 * 用法（在工作脚本目录下）：
 *     node 扩展/_dev/xlsx_test.js
 *
 * 会读 生成产物/示例数据/台账_模拟.xlsx，打印解析出的工作表与行，
 * 并与 Python(openpyxl) 的结果逐格比对。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const xlsx = require("../src/core/xlsx.js");

const ROOT = path.resolve(__dirname, "..", "..", "..");
const FILE = path.join(ROOT, "生成产物", "示例数据", "台账_模拟.xlsx");

function toArrayBuffer(buf) {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

(async () => {
  if (!fs.existsSync(FILE)) {
    console.error(`找不到测试文件：${FILE}`);
    process.exit(1);
  }

  const raw = fs.readFileSync(FILE);
  console.log(`文件 ${path.basename(FILE)}  ${(raw.length / 1024).toFixed(1)} KB`);

  const wb = await xlsx.read(toArrayBuffer(raw));
  console.log(`工作表 ${wb.sheets.length} 个：${wb.sheets.map((s) => s.name).join(" / ")}`);

  const ws = wb.sheets[0];
  console.log(`第一个表「${ws.name}」共 ${ws.rows.length} 行，${ws.rows[0] ? ws.rows[0].length : 0} 列\n`);

  ws.rows.slice(0, 8).forEach((row, i) => {
    console.log(`  ${String(i + 1).padStart(2)} | ${row.join(" | ").slice(0, 110)}`);
  });

  // 与 Python 侧结果对比（若存在 expected_ledger.json）
  const expPath = path.join(__dirname, "expected_ledger.json");
  if (!fs.existsSync(expPath)) {
    console.log("\n（还没有 Python 侧期望值，跳过逐格比对）");
    return;
  }
  const exp = JSON.parse(fs.readFileSync(expPath, "utf8"));
  let diff = 0;
  const maxRows = Math.max(exp.rows.length, ws.rows.length);
  for (let r = 0; r < maxRows; r++) {
    const a = exp.rows[r] || [];
    const b = ws.rows[r] || [];
    const maxCols = Math.max(a.length, b.length);
    for (let c = 0; c < maxCols; c++) {
      const va = a[c] === undefined ? "" : String(a[c]);
      const vb = b[c] === undefined ? "" : String(b[c]);
      if (va !== vb) {
        diff++;
        if (diff <= 12) {
          console.log(`  ✗ 第${r + 1}行第${c + 1}列  Python=${JSON.stringify(va)}  JS=${JSON.stringify(vb)}`);
        }
      }
    }
  }
  if (diff === 0) console.log(`\n✓ 与 openpyxl 逐格一致（${exp.rows.length} 行 × ${exp.cols} 列）`);
  else console.log(`\n✗ 共 ${diff} 格不一致`);
})().catch((e) => {
  console.error("解析失败：", e && e.message);
  process.exit(1);
});

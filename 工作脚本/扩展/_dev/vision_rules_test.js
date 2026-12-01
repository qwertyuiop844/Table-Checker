/**
 * _dev/vision_rules_test.js —— 视觉通道的判定规则离线测试
 *
 * 只测纯逻辑（不发请求、不花钱、不需要 Key）：
 *   两遍互校怎么判"同一格"、表头对不齐怎么补、模型返回脏 JSON 怎么剥。
 *
 * 这些规则错了，要么把真实的数字错误放过去，要么把正常记录全标成待复核，
 * 所以必须能用断言钉住，而不是靠"看着差不多"。
 */

const path = require("path");
require(path.join(__dirname, "..", "src", "bg", "vision.js"));

const V = globalThis.GDVision;
let pass = 0;
const fails = [];

function ok(name, cond, extra) {
  if (cond) pass++;
  else fails.push(`${name}${extra ? "  → " + extra : ""}`);
}

// ---------------------------------------------------------------- sameCell
const same = [
  ["同一格原文相同", "118.00元", "118.00元"],
  ["空格差异不算错", "马伯庸 / 民主", "马伯庸/民主"],
  ["带不带人评价不算错", "5298人评价", "5298"],
  ["带不带元不算错", "118.00元", "118.00"],
  ["去掉元后数值相同", "118.00元", "118"],
  ["千分位不影响", "1,234.50", "1234.5"],
  ["整数与小数同值", "52", "52.0"],
  ["中文逗号当分隔", "1，234", "1234"],
  ["空对空算一致", "", ""],
  // 18.50% 与 18.5 是同一个数，跟核对引擎的 formatOnly 口径一致，
  // 两遍互校时不该因为这一点被判成"不一致"
  ["百分比与小数同值算一致", "18.50%", "18.5"],
];
for (const [name, a, b] of same) ok(name, V.sameCell(a, b) === true, `${a} vs ${b}`);

const differ = [
  ["末位不同必须判不一致", "3.56", "3.58"],
  ["单位不同但数不同", "118.00元", "119.00元"],
  ["一边空一边有值不算一致", "5298人评价", ""],
  ["文字不同", "秦二世必须死", "秦二世"],
  ["日期不同", "2026-4", "2025-4"],
];
for (const [name, a, b] of differ) ok(name, V.sameCell(a, b) === false, `${a} vs ${b}`);

// ---------------------------------------------------------------- sameRow
ok(
  "整行一致（含装饰差异）",
  V.sameRow(["素食者", "8.1", "163747人评价"], ["素食者", "8.1", "163747"]) === true
);
ok(
  "整行里有一格数值不对就不算一致",
  V.sameRow(["素食者", "8.1", "163747人评价"], ["素食者", "8.2", "163747"]) === false
);
ok("列数不同不算一致", V.sameRow(["a", "b"], ["a"]) === false);
ok("空行不算一致", V.sameRow([], []) === false);

// ---------------------------------------------------------------- fitToHeaders
ok("短行补空", JSON.stringify(V.fitToHeaders([["a", "b"]], 4)) === JSON.stringify([["a", "b", "", ""]]));
ok("长行截断", JSON.stringify(V.fitToHeaders([["a", "b", "c"]], 2)) === JSON.stringify([["a", "b"]]));
ok("长度对的原样返回", JSON.stringify(V.fitToHeaders([["a", "b"]], 2)) === JSON.stringify([["a", "b"]]));

// ---------------------------------------------------------------- parseJson
ok("直接是 JSON", V.parseJson('{"a":1}') !== null);
ok("带 ```json 包裹", V.parseJson('```json\n{"a":1}\n```') !== null);
ok("前面有一句废话", V.parseJson('好的，结果如下：{"a":1}') !== null);
ok("空字符串返回 null", V.parseJson("") === null);
ok("半截 JSON 返回 null", V.parseJson('{"a":') === null);
ok("纯文本返回 null", V.parseJson("我读不出来") === null);

// 大括号出现在正文里的情况：必须取最外层
const messy = '说明{不是JSON} 然后 {"rows":[["书","元"]],"headers":["名","价"]} 结束';
ok("取最外层大括号", (() => {
  const r = V.parseJson(messy);
  return r && r.rows && r.rows[0][0] === "书";
})());

// ---------------------------------------------------------------- 配置门槛
ok("视觉识别默认开启", V.DEFAULTS.enabled === true);
ok("规则建议默认开启", V.DEFAULTS.rulesEnabled === true);
ok("没 Key 不放行", V.readiness({ apiKey: "", baseUrl: "x", enabled: true }).ok === false);
ok("关着也不放行", V.readiness({ apiKey: "k", baseUrl: "x", enabled: false }).ok === false);
ok("齐了才放行", V.readiness({ apiKey: "k", baseUrl: "x", enabled: true }).ok === true);
ok("规则建议关闭不放行", V.ruleReadiness({ apiKey: "k", baseUrl: "x", rulesEnabled: false }).ok === false);
ok("规则建议齐了才放行", V.ruleReadiness({ apiKey: "k", baseUrl: "x", rulesEnabled: true }).ok === true);

// ---------------------------------------------------------------- 规则规划（不发真实请求）
(async () => {
  const fakeKey = "test-secret-key-never-print";
  let auth = "";
  const oldFetch = globalThis.fetch;
  const oldChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({
          [V.STORE_KEY]: { apiKey: fakeKey, baseUrl: "https://example.invalid", rulesEnabled: true, enabled: true },
        }),
      },
    },
  };
  globalThis.fetch = async (_url, opts) => {
    auth = String(opts && opts.headers && opts.headers.Authorization || "");
    return {
      ok: true,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              action: "derived",
              target: "BMI",
              expression: "round({体重}/({身高}/100)^2, 2)",
              inputs: ["身高", "体重"],
              rounding: 2,
              tolerance: 0.01,
              reason: "身高体重计算",
              confidence: 0.9,
            }),
          },
        }],
      }),
    };
  };
  try {
    const r = await V.planRule({ target: "BMI", ledgerColumns: ["身高", "体重", "BMI"] });
    ok("规则规划返回受控派生规则", r.ok && r.rule.action === "derived" && /round/.test(r.rule.expression), r);
    ok("请求使用后台密钥鉴权", auth === "Bearer " + fakeKey);
    ok("返回给页面的规则不含密钥", JSON.stringify(r).indexOf(fakeKey) < 0);
  } finally {
    globalThis.fetch = oldFetch;
    globalThis.chrome = oldChrome;
  }

  console.log(`视觉规则离线测试：${pass} 项通过，${fails.length} 项失败`);
  if (fails.length) {
    for (const f of fails) console.log("  ✗ " + f);
    process.exitCode = 1;
  }
})();

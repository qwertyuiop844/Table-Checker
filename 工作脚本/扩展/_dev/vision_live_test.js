/**
 * _dev/vision_live_test.js —— 视觉通道联网端到端测试
 *
 * 跑的是 src/bg/vision.js 里的真实代码（recognize 全流程），
 * 只是把 chrome.storage 换成一个假的，Key 从环境变量进来。
 *
 *   GD_KEY=xxx node _dev/vision_live_test.js _dev/cards.png
 *
 * 会真的调用接口、真的花钱/耗额度，所以只在需要验证时手动跑。
 */

const fs = require("fs");
const path = require("path");

const KEY = process.env.GD_KEY || "";
if (!KEY) {
  console.error("缺少 GD_KEY 环境变量");
  process.exit(2);
}

globalThis.chrome = {
  storage: {
    local: {
      get: async () => ({
        "gd.vision": {
          apiKey: KEY,
          baseUrl: process.env.GD_URL || "https://open.bigmodel.cn/api/paas/v4/chat/completions",
          model: process.env.GD_MODEL || "glm-5.3-flash",
          enabled: true,
          auto: true,
          verify: true,
          maxWidth: 1400,
        },
      }),
      set: async () => {},
    },
  },
};

require(path.join(__dirname, "..", "src", "bg", "vision.js"));
const V = globalThis.GDVision;

(async () => {
  const file = process.argv[2];
  if (!file) {
    console.error("用法：node _dev/vision_live_test.js <图片>");
    process.exit(2);
  }
  const abs = path.resolve(file);
  const mime = path.extname(abs).toLowerCase() === ".png" ? "image/png" : "image/jpeg";
  const dataUrl = `data:${mime};base64,${fs.readFileSync(abs).toString("base64")}`;

  console.log(`图片 ${path.basename(abs)}  ${Math.round(dataUrl.length / 1024)} KB`);
  const res = await V.recognize({ dataUrl, hint: "这是网页上的图书卡片列表" });

  console.log("\n--- 结果 ---");
  console.log("ok        :", res.ok);
  if (!res.ok) {
    console.log("why/error :", res.why, res.error);
    process.exit(1);
  }
  console.log("page_type :", res.pageType);
  console.log("耗时      :", res.ms + "ms");
  console.log("遍数      :", res.passes);
  console.log("列 (" + res.headers.length + ") :", res.headers.join(" / "));
  console.log("行        :", res.rows.length);

  const agreed = (res.agree || []).filter((a) => a === true).length;
  const disagreed = (res.agree || []).filter((a) => a === false).length;
  console.log(`互校      : 一致 ${agreed} 条，不一致 ${disagreed} 条，未跑 ${res.rows.length - agreed - disagreed} 条`);

  res.rows.forEach((row, i) => {
    const a = res.agree[i];
    const mark = a === true ? "✓" : a === false ? "✗" : "?";
    const note = (res.notes || [])[i];
    console.log(` ${String(i + 1).padStart(2)} ${mark}${note ? " " + note : ""} | ` + row.join(" | "));
  });

  const width = res.headers.length;
  const bad = res.rows.filter((r) => r.length !== width).length;
  console.log(`\n列宽一致：${bad ? "否，有 " + bad + " 行" : "是"}`);
  if (bad || disagreed) process.exitCode = 1;
})();

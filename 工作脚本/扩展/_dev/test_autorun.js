/**
 * test_autorun.js —— 验证「一键走完整流程」按钮真的能跑出结果
 *
 * 面试官（或任何不想手点的人）会点它，所以它必须自己走到底。
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { CDP } = require("./cdp");

const PORT = process.argv[2] || "9251";
const OUT = path.join(__dirname, "out_demo");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const tabs = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const p = await new CDP(tabs.find((t) => t.type === "page").webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  await p.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  const errors = [];
  p.on("Runtime.exceptionThrown", (e) =>
    errors.push((e.exceptionDetails.exception?.description || "").split("\n")[0]));

  await p.send("Page.navigate", { url: (process.env.DEMO_URL || "http://127.0.0.1:8770/demo/") });

  const ev = async (x) => (await p.send("Runtime.evaluate", { expression: x, returnByValue: true, awaitPromise: true })).result.value;

  // 线上首次打开要下载 33 个脚本，固定 sleep 会点早了（点早等于没点）。
  const ready = await ev(`(async () => {
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      const f = document.getElementById('sys');
      const w = f && f.contentWindow;
      if (w && w.__GONGDAN_ASSIST) return Date.now() - t0;
      await new Promise(r => setTimeout(r, 200));
    }
    return -1;
  })()`);
  if (ready < 0) throw new Error("扩展在 25 秒内没有就绪");
  console.log(`就绪耗时 ${ready}ms`);

  console.log("点前:", JSON.stringify(await ev(`
    (() => { const w = document.getElementById('sys').contentWindow;
      const st = w.__GONGDAN_ASSIST._state;
      return { result: st.result ? st.result.diffs.length : null, led: !!st.ledger }; })()
  `)));

  await ev(`document.getElementById('autoBtn').click(), 1`);
  console.log("已点击，等待 15 秒…");
  await sleep(15000);

  const after = await ev(`
    (() => {
      const w = document.getElementById('sys').contentWindow;
      const st = w.__GONGDAN_ASSIST._state;
      const r = st.result;
      const btn = document.getElementById('autoBtn');
      return {
        page: st.pageNo, active: st.pv ? w.__GD.preview.stats(st.pv).active : 0,
        diffs: r ? r.diffs.length : null,
        matched: r ? r.matched : null,
        sysOrders: r ? r.systemOrders : null, ledOrders: r ? r.ledgerOrders : null,
        btnText: btn.textContent.trim(), btnDisabled: btn.disabled,
      };
    })()
  `);
  console.log("点后:", JSON.stringify(after));

  const kinds = await ev(`
    (() => {
      const w = document.getElementById('sys').contentWindow;
      const r = w.__GONGDAN_ASSIST._state.result;
      return r ? r.diffs.map(d => (d.kind || d.type || '?') + ':' + (d.key || d.order || (d.row && d.row.key) || '')) : null;
    })()
  `);
  console.log("差异类型:", JSON.stringify(kinds));

  const r = await p.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(OUT, "g1_autorun.png"), Buffer.from(r.data, "base64"));
  console.log("错误:", errors.length ? errors.slice(0, 4) : "无");
  p.close();
})().catch((e) => { console.error("失败:", e.message); process.exit(1); });

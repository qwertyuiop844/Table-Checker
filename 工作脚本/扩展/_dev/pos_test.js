/** 位置记忆：刷新页面后，面板应该回到上次拖到的地方 */
const { CDP } = require("./cdp");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const t = list.find((x) => x.type === "page");
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2800);
  const r = await p.send("Runtime.evaluate", {
    expression: `(()=>{const n=document.querySelector('.host').shadowRoot.querySelector('.panel');
      if(!n) return null; const b=n.getBoundingClientRect();
      return {l:Math.round(b.left),t:Math.round(b.top),h:Math.round(b.height)};})()`,
    returnByValue: true,
  });
  console.log("刷新后面板位置:", JSON.stringify(r.result.value), "（期望约 537,134）");
  p.close();
})().catch((e) => console.error("FAIL", e.message));

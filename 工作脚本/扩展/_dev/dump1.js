const { CDP } = require("./cdp");
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const p = await new CDP(list.find(x => x.type === "page").webSocketDebuggerUrl).connect();
  await p.send("Page.enable"); await p.send("Page.reload", { ignoreCache: true });
  await sleep(2500);
  const ev = async e => (await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  console.log("page1 rows:", await ev(`Array.from(document.querySelectorAll('tbody tr')).map(tr=>Array.from(tr.children).map(td=>td.textContent.trim()).join('|')).join('\\n')`));
  p.close();
})().catch(e => console.error("FAIL", e.message));

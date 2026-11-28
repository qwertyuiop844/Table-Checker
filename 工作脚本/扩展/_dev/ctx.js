const { CDP } = require("./cdp");
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const p = await new CDP(list.find(x => x.type === "page").webSocketDebuggerUrl).connect();
  const ctxs = [];
  p.on("Runtime.executionContextCreated", (e) => ctxs.push(e.context));
  await p.send("Runtime.enable");
  await sleep(600);
  const iso = ctxs.filter(c => c.auxData && c.auxData.type === "isolated");
  console.log("isolated contexts:", iso.map(c => c.id + " " + c.name).join(" | ") || "(none)");
  const target = iso[iso.length - 1];
  if (!target) { p.close(); return; }
  const ev = async e => {
    const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, contextId: target.id });
    if (r.exceptionDetails) return "ERR " + JSON.stringify(r.exceptionDetails.text);
    return r.result.value;
  };
  console.log("scan:", await ev("JSON.stringify(window.__GD.scan.readPage().orders.map(o=>({id:o.orderId,st:o.status,ph:o.phone})))"));
  p.close();
})().catch(e => console.error("FAIL", e.message));

const path = require("path");
const { CDP } = require("./cdp");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LEDGER = path.resolve(__dirname, "台账_e2e.xlsx");
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const p = await new CDP(list.find(x => x.type === "page").webSocketDebuggerUrl).connect();
  const ctxs = [];
  p.on("Runtime.executionContextCreated", e => ctxs.push(e.context));
  await p.send("Runtime.enable");
  await p.send("Page.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2500);

  const iso = () => ctxs.filter(c => c.auxData && c.auxData.type === "isolated").pop();
  const evIso = async (e) => {
    const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, contextId: iso().id, awaitPromise: true });
    return r.exceptionDetails ? "ERR " + (r.exceptionDetails.exception || {}).description : r.result.value;
  };
  const ev = async e => (await p.send("Runtime.evaluate", { expression: e, returnByValue: true })).result.value;
  const ui = s => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(s)})`;

  const pt = await ev(`(()=>{const r=${ui(".mini-btn")}.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  const ch = p.waitFor("Page.fileChooserOpened", 6000);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"])
    await p.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 });
  const o = await ch;
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: o.backendNodeId });
  for (let i = 0; i < 40; i++) { if ((await ev(`((${ui(".row .v")}||{}).textContent||"")`)).includes("台账_e2e")) break; await sleep(150); }
  await sleep(500);
  console.log("state:", await evIso("JSON.stringify({n:__GONGDAN_ASSIST._state.ledger.orders.length, picked:__GONGDAN_ASSIST._state.userPicked})"));
  await evIso("__GONGDAN_ASSIST._runCheck()");
  await sleep(1200);
  console.log("session:", await evIso("JSON.stringify(Array.from(__GONGDAN_ASSIST._state.session.values()).map(o=>o.orderId+':'+o.status))"));
  console.log("chips:", await ev(`Array.from(document.querySelector('.host').shadowRoot.querySelectorAll('.chip')).map(n=>n.textContent).join('|')`));
  console.log("diffs:", await evIso("JSON.stringify((__GONGDAN_ASSIST._state.result||{diffs:[]}).diffs.map(d=>({k:d.kind,id:d.orderId,m:d.message})))"));
  p.close();
})().catch(e => console.error("FAIL", e.message));

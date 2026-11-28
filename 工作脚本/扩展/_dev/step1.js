const fs = require("fs"); const path = require("path");
const { CDP } = require("./cdp");
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LEDGER = path.resolve(__dirname, "../../../生成产物/示例数据/台账_模拟.xlsx");
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const p = await new CDP(list.find(x => x.type === "page").webSocketDebuggerUrl).connect();
  await p.send("Page.enable"); await p.send("Runtime.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2500);
  const ev = async e => (await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true })).result.value;
  const ui = s => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(s)})`;
  const txt = s => `((${ui(s)}||{}).textContent||'')`;

  const pt = await ev(`(()=>{const r=${ui(".mini-btn")}.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
  const ch = p.waitFor("Page.fileChooserOpened", 6000);
  for (const type of ["mouseMoved","mousePressed","mouseReleased"])
    await p.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: type==="mouseMoved"?"none":"left", clickCount: 1 });
  const o = await ch;
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: o.backendNodeId });
  for (let i=0;i<40;i++){ if ((await ev(txt(".row .v"))).includes("条工单")) break; await sleep(150); }
  console.log("台账:", await ev(txt(".row .v")));

  await ev(`${ui(".primary")}.click()`);
  await sleep(1200);
  console.log("本页:", await ev(txt(".row:nth-child(2) .v")));
  console.log("计数:", await ev(`Array.from(document.querySelector('.host').shadowRoot.querySelectorAll('.chip')).map(n=>n.textContent).join(' | ')`));
  console.log("卡片:\n" + await ev(`Array.from(document.querySelector('.host').shadowRoot.querySelectorAll('.card')).map(c=>[...c.querySelectorAll('.tag,.oid,.msg')].map(n=>n.textContent).join(' | ')).join('\\n')`));
  p.close();
})().catch(e => console.error("FAIL", e.message));

/** 通用台账：选一份"表头在第 4 行、列名很冷门"的表，看面板认不认得 */
const path = require("path");
const { CDP } = require("./cdp");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LEDGER = path.resolve(__dirname, process.argv[2] || "台账_通用测试.xlsx");
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const p = await new CDP(list.find((x) => x.type === "page").webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  await p.send("Page.setInterceptFileChooserDialog", { enabled: true });
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(2600);
  const ev = async (e) => (await p.send("Runtime.evaluate", { expression: e, returnByValue: true })).result.value;
  const sr = (s) => `document.querySelector('.host').shadowRoot.querySelector(${JSON.stringify(s)})`;
  const pt = await ev(`(()=>{const r=${sr(".mini-btn")}.getBoundingClientRect();
    return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
  const ch = p.waitFor("Page.fileChooserOpened", 6000);
  for (const type of ["mouseMoved","mousePressed","mouseReleased"])
    await p.send("Input.dispatchMouseEvent", { type, x: pt.x, y: pt.y, button: type==="mouseMoved"?"none":"left", clickCount:1 });
  const o = await ch;
  await p.send("DOM.setFileInputFiles", { files: [LEDGER], backendNodeId: o.backendNodeId });
  await sleep(1800);
  console.log("台账行:", await ev(`(${sr(".row .v")}||{}).textContent`));
  console.log("提示气泡:", await ev(`(${sr(".toast")}||{}).textContent`));
  p.close();
})().catch((e) => console.error("FAIL", e.message));

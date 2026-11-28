const { CDP, browserWs } = require("./cdp");
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const t = list.find(x => x.type === "page");
  console.log("targets:", list.map(x => x.type + ":" + x.url.slice(0, 60)).join(" | "));
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  p.on("Runtime.consoleAPICalled", (e) => console.log("console:", e.type, e.args.map(a => a.value || a.description).join(" ")));
  p.on("Runtime.exceptionThrown", (e) => console.log("EXC:", JSON.stringify(e.exceptionDetails.text), e.exceptionDetails.exception && e.exceptionDetails.exception.description));
  await p.send("Page.enable");
  await p.send("Page.reload", { ignoreCache: true });
  await sleep(3500);
  const r = await p.send("Runtime.evaluate", { expression: `JSON.stringify({host: !!document.querySelector('.host'), body: document.body.children.length, title: document.title, globals: Object.keys(window).filter(k=>k.includes('GONGDAN')||k.includes('__GD'))})`, returnByValue: true });
  console.log("probe:", r.result.value);
  p.close();
})().catch(e => console.error("FAIL", e.message));

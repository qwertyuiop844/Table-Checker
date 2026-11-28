const { CDP } = require("./cdp");
(async () => {
  const list = await (await fetch("http://127.0.0.1:9223/json/list")).json();
  const t = list.find(x => x.type === "page");
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  const r = await p.send("Runtime.evaluate", {
    expression: `Array.from(document.querySelector('.host').shadowRoot.querySelectorAll('.card')).map(c=>[...c.querySelectorAll('.tag,.oid,.msg')].map(n=>n.textContent).join(' | ')).join('\\n')`,
    returnByValue: true,
  });
  console.log(r.result.value);
  p.close();
})().catch(e => console.error("FAIL", e.message));

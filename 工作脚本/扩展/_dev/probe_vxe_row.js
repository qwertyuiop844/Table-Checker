"use strict";
const fs = require("fs"), path = require("path");
const { CDP } = require("./cdp");
const PORT = process.env.CDP_PORT || "9271";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ev(p, expr) {
  const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent("https://vxetable.cn/v3/#/toolbar/api")}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  await sleep(6000);
  const out = await ev(p, `(() => {
    const rows = [...document.querySelectorAll("table.vxe-table--body tr")];
    const hit = rows.filter(r => /P0PUP|POPUPCLASSNAME|isFooter|queryMethod/.test(r.textContent));
    return hit.map(r => ({
      text: r.innerText.slice(0,120),
      html: r.outerHTML.slice(0, 900),
    }));
  })()`);
  console.log(JSON.stringify(out, null, 1).slice(0, 4000));
  process.exit(0);
})();

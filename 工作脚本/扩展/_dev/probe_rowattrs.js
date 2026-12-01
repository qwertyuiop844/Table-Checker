"use strict";
const { CDP } = require("./cdp");
const PORT = process.env.CDP_PORT || "9271";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function ev(p, e) {
  const r = await p.send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  return r.result.value;
}
(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(process.argv[2])}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let k = 0; k < 100; k++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(4000);
  for (const y of [0, 3400]) {
    const out = await ev(p, `(() => {
      const w = document.querySelector(".vxe-table--body-inner-wrapper");
      if (w) w.scrollTop = ${y};
      return new Promise(res => setTimeout(() => {
        const trs = [...document.querySelectorAll(".vxe-table--body tr")].slice(0, 3);
        res(JSON.stringify({
          scrollTop: w ? w.scrollTop : null,
          attrs: trs.map(tr => ({
            attrs: [...tr.attributes].map(a => a.name + "=" + String(a.value).slice(0, 40)),
            style: tr.getAttribute("style"),
            first: tr.innerText.replace(/\\s+/g, " ").slice(0, 60),
            cells: [...tr.cells].map(c => [...c.attributes].map(a=>a.name).join(",")),
          })),
        }, null, 1));
      }, 600));
    })()`);
    console.log("--- scrollTop=" + y + " ---");
    console.log(out);
  }
  p.close(); process.exit(0);
})();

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
  const url = process.argv[2], wait = parseInt(process.argv[3] || "5000", 10);
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable"); await p.send("Page.enable");
  for (let i = 0; i < 60; i++) { if ((await ev(p, "document.readyState").catch(() => "")) === "complete") break; await sleep(150); }
  await sleep(wait);
  const info = await ev(p, `(() => {
    const out = [];
    document.querySelectorAll("table").forEach((t) => {
      const r = t.getBoundingClientRect();
      const cls = (t.className||"").toString();
      if (!r.height && !r.width) return;
      const head = t.tHead ? [...t.tHead.rows].map(tr=>[...tr.cells].map(c=>(c.innerText||"").replace(/\\s+/g," ").trim()).join(" | ")) : [];
      out.push({
        cls: cls.slice(0,40),
        y: Math.round(r.top + window.scrollY), h: Math.round(r.height), w: Math.round(r.width),
        rows: (t.tBodies.length ? [...t.tBodies].reduce((s,b)=>s+b.rows.length,0) : t.rows.length),
        head: head.slice(0,2),
      });
    });
    return JSON.stringify({ total: out.length, docH: document.documentElement.scrollHeight, vh: window.innerHeight, list: out });
  })()`);
  const d = JSON.parse(info);
  console.log("table 总数:", d.total, " 文档高:", d.docH, " 视口:", d.vh);
  d.list.forEach((t, i) => {
    console.log(`[${i}] .${t.cls}  y=${t.y} h=${t.h} w=${t.w} 行=${t.rows}`);
    (t.head||[]).forEach(h => console.log("     head: " + h));
  });
  p.close();
})();

const { CDP } = require("./cdp");
const PORT = process.env.CDP_PORT || "9271";

const EXTRACT = `(() => {
  const out = [];
  document.querySelectorAll("table").forEach((t) => {
    const r = t.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const rows = [...t.rows];
    out.push({
      cls: (t.className || "").toString().slice(0, 30),
      pcls: ((t.parentElement && t.parentElement.className) || "").toString().slice(0, 30),
      gcls: ((t.parentElement && t.parentElement.parentElement && t.parentElement.parentElement.className) || "").toString().slice(0, 26),
      x: Math.round(r.left), y: Math.round(r.top),
      w: Math.round(r.width), h: Math.round(r.height),
      n: rows.length,
      cols: rows.length ? Math.max(...rows.slice(0, 40).map(x => [...x.cells].reduce((s,c)=>s+(parseInt(c.colSpan||1,10)||1),0))) : 0,
      head: rows.slice(0, 3).map(tr => [...tr.cells].map(c => (c.innerText || "").replace(/\\s+/g," ").trim().slice(0, 16))),
    });
  });
  return JSON.stringify(out);
})()`;

(async () => {
  const url = process.argv[2];
  const waitCell = parseInt(process.argv[3] || "3000", 10);
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  const ev = async (e) => {
    const r = await p.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.text || "") + " " + ((d.exception && d.exception.description) || ""));
    }
    return r.result.value;
  };
  const tryEv = async (e) => { try { return await ev(e); } catch (_) { return null; } };
  const t0 = Date.now();
  let best = 0;
  while (Date.now() - t0 < 25000) {
    await new Promise(r => setTimeout(r, 500));
    const st = await tryEv("document.readyState + '|' + document.querySelectorAll('table').length + '|' + ((document.body && document.body.innerText) || '').length");
    if (!st) continue;
    const [rs, nt, len] = st.split("|");
    best = parseInt(nt, 10);
    if (rs === "complete" && best > 0 && parseInt(len, 10) > 800) break;
  }
  await new Promise(r => setTimeout(r, waitCell));
  const info = await tryEv("JSON.stringify({title:document.title,url:location.href,tables:document.querySelectorAll('table').length,text:(document.body.innerText||'').length})");
  console.log("页面:", info);
  const raw = await tryEv(EXTRACT);
  const list = JSON.parse(raw);
  console.log("\n表格明细（按面积降序）：");
  list.sort((a, b) => b.w * b.h - a.w * a.h);
  list.slice(0, 12).forEach((t, i) => {
    console.log(`\n[${i}] .${t.cls}  父.${t.pcls}  祖父.${t.gcls}`);
    console.log(`    rect=(${t.x},${t.y}) ${t.w}x${t.h}  行=${t.n} 列=${t.cols}`);
    t.head.forEach((h, k) => console.log(`    r${k}: ${JSON.stringify(h)}`));
  });
  p.close();
})();

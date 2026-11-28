const { CDP, browserWs } = require("./cdp");
(async () => {
  const b = await new CDP(await browserWs(9223)).connect();
  const r = await b.send("Target.getTargets");
  console.log(r.targetInfos.map(t => `${t.type} | ${t.url.slice(0,80)}`).join("\n"));
  b.close();
})().catch(e => console.error("FAIL", e.message));

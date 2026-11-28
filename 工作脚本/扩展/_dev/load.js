const { CDP, browserWs } = require("./cdp");
const path = require("path");
(async () => {
  const b = await new CDP(await browserWs(9223)).connect();
  try {
    const r = await b.send("Extensions.loadUnpacked", { path: path.resolve("devext") });
    console.log("loaded:", JSON.stringify(r));
  } catch (e) {
    console.log("loadUnpacked failed:", e.message);
    const r = await b.send("Extensions.getExtensions").catch(e2 => ({ err: e2.message }));
    console.log("getExtensions:", JSON.stringify(r));
  }
  const t = await b.send("Target.getTargets");
  console.log(t.targetInfos.map(x => `${x.type} | ${x.url.slice(0,80)}`).join("\n"));
  b.close();
})().catch(e => console.error("FAIL", e.message));

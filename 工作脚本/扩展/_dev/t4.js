const { CDP, browserWs } = require("./cdp");
(async () => {
  const b = await new CDP(await browserWs(9223));
  await b.connect();
  const id = "opalmgaimjbmjbcikgclgaanonflmmdp";
  for (const [m, p] of [["Extensions.setEnabled", { id, enabled: true }], ["Extensions.enable", { id }], ["Extensions.install", {}]]) {
    try { console.log(m, "=>", JSON.stringify(await b.send(m, p))); } catch (e) { console.log(m, "ERR", e.message); }
  }
  console.log("state:", JSON.stringify(await b.send("Extensions.getExtensions", {})));
  b.close();
})().catch(e => console.error("FAIL", e.message));

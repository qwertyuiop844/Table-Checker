const { CDP, browserWs } = require("./cdp");
(async () => {
  const b = await new CDP(await browserWs(9223));
  await b.connect();
  for (const m of ["Extensions.getExtensions", "Extensions.getStorageItems"]) {
    try { console.log(m, "=>", JSON.stringify(await b.send(m, {}))); } catch (e) { console.log(m, "ERR", e.message); }
  }
  b.close();
})().catch(e => console.error("FAIL", e.message));

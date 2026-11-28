const { CDP } = require("./cdp");
(async () => {
  const url = process.argv[3];
  const list = await (await fetch(`http://127.0.0.1:${process.argv[2]}/json/list`)).json();
  const t = list.find((x) => x.type === "page");
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Page.enable");
  await p.send("Page.navigate", { url });
  p.close();
  console.log("navigated:", url);
})().catch((e) => console.error("FAIL", e.message));

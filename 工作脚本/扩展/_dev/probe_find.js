"use strict";
const { CDP } = require("./cdp");
const PORT=process.env.CDP_PORT||"9271";
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function ev(p,e){const r=await p.send("Runtime.evaluate",{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.exception&&r.exceptionDetails.exception.description)||r.exceptionDetails.text);return r.result.value;}
(async()=>{
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(process.argv[2])}`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<80;i++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
  await sleep(4500);
  console.log("页面文字里有 prefix-icon:", await ev(p,`(document.body.innerText||"").includes("prefix-icon")`));
  console.log("页面文字里有 popup-config:", await ev(p,`(document.body.innerText||"").includes("popup-config")`));
  console.log("body 文字长度:", await ev(p,`(document.body.innerText||"").length`));
  console.log("body 里 'Props' 出现次数:", await ev(p,`((document.body.innerText||"").match(/Props/g)||[]).length`));
  console.log("表格容器数:", await ev(p,`document.querySelectorAll(".vxe-table").length`));
  console.log("tabs:", await ev(p,`[...document.querySelectorAll("[class*=tab]")].map(e=>e.className.toString().slice(0,30)).slice(0,8).join(" / ")`));
  p.close();
})();

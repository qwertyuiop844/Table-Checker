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
  console.log("树形按钮总数:", await ev(p,`document.querySelectorAll(".vxe-cell--tree-btn").length`));
  console.log("已展开(rotate-90):", await ev(p,`document.querySelectorAll(".vxe-cell--tree-btn i.rotate-90").length`));
  console.log("折叠数:", await ev(p,`document.querySelectorAll(".vxe-cell--tree-btn i:not(.rotate-90)").length`));
  console.log("scrollHeight 前:", await ev(p,`(document.querySelector(".vxe-table--body-inner-wrapper")||{}).scrollHeight`));
  // 反复点折叠按钮，直到没有新的
  for(let round=0; round<8; round++){
    const n = await ev(p,`(()=>{const bs=[...document.querySelectorAll(".vxe-cell--tree-btn i:not(.rotate-90)")];bs.forEach(b=>b.click());return bs.length;})()`);
    console.log("  第"+(round+1)+"轮点击", n, "个");
    if(!n) break;
    await sleep(900);
  }
  console.log("scrollHeight 后:", await ev(p,`(document.querySelector(".vxe-table--body-inner-wrapper")||{}).scrollHeight`));
  p.close();
})();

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
  await sleep(5000);
  const out=await ev(p,`(()=>{
    const rows=[...document.querySelectorAll("table.vxe-table--body tr")];
    const tr=rows.find(r=>/vxe-table@/.test(r.innerText));
    if(!tr) return "没找到含版本号的行";
    const td=tr.cells[0];
    return JSON.stringify({rowText:(tr.innerText||"").replace(/\\s+/g," ").slice(0,80), tdHtml:td.innerHTML.slice(0,600)});
  })()`);
  console.log(out);
  p.close();
})();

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
  await sleep(3500);
  const out=await ev(p,`(()=>{
    const lis=[...document.querySelectorAll("li.subject-item")];
    const bad=[];
    lis.forEach((li,i)=>{
      const h2=li.querySelector("h2");
      const title=h2?(h2.innerText||"").replace(/\\s+/g," ").trim():"";
      if(/^\\d+$/.test(title)||!title){
        bad.push({i, title, h2html:(h2?h2.outerHTML:"").slice(0,300), liText:(li.innerText||"").replace(/\\s+/g," ").slice(0,160)});
      }
    });
    return JSON.stringify({total:lis.length, bad:bad.slice(0,3)});
  })()`);
  const d=JSON.parse(out);
  console.log("卡片数", d.total, " 可疑", d.bad.length);
  d.bad.forEach(b=>{
    console.log("\n#" + b.i + " 标题=「" + b.title + "」");
    console.log("  h2: " + b.h2html);
    console.log("  文: " + b.liText);
  });
  p.close();
})();

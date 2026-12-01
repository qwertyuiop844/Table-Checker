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
  for(let i=0;i<25;i++){
    const found=JSON.parse(await ev(p,`(()=>{
      const keys=${JSON.stringify((process.argv[3]||"isFooter").split(","))};
      const out=[];
      document.querySelectorAll("table.vxe-table--body tr").forEach(tr=>{
        const t0=tr.cells[0]?tr.cells[0].innerText.trim():"";
        if(keys.includes(t0)){
          out.push({a:t0, cells:[...tr.cells].map(c=>c.innerText.replace(/\\s+/g," ").trim()), html:[...tr.cells].map(c=>c.innerHTML.replace(/\\s+/g," ").slice(0,220))});
        }
      });
      return JSON.stringify(out.slice(0,3));
    })()`));
    if(found.length){
      found.forEach(f=>{
        console.log("属性:", f.a);
        console.log("  格值:", JSON.stringify(f.cells));
        f.html.forEach((h,i)=>console.log("  td"+i+":", h));
      });
      break;
    }
    await ev(p,`(()=>{const el=[...document.querySelectorAll("*")].filter(e=>{const s=getComputedStyle(e);return /auto|scroll/.test(s.overflowY)&&e.scrollHeight-e.clientHeight>60}).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
      if(el) el.scrollTop=Math.min(el.scrollTop+Math.max(120,el.clientHeight*0.6),el.scrollHeight);})()`);
    await sleep(420);
  }
  p.close();
})();

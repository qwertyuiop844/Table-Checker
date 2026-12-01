/** 只按 DOM 逐屏滚动，统计"屏幕上真的出现过哪些属性值"，用来判断是采集丢行还是页面折叠 */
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
  const seen=new Set(); let step=0, lastTop=-1;
  for(;step<120;step++){
    const info=JSON.parse(await ev(p,`(()=>{
      const el=[...document.querySelectorAll("*")].filter(e=>{const s=getComputedStyle(e);return /auto|scroll/.test(s.overflowY)&&e.scrollHeight-e.clientHeight>60}).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
      const vals=[...document.querySelectorAll("table.vxe-table--body tr")].map(tr=>{
        const td=tr.cells[0]; return td?td.innerText.replace(/\\s+/g," ").trim():"";
      }).filter(Boolean);
      return JSON.stringify({top: el?Math.round(el.scrollTop):-1, max: el?el.scrollHeight:0, ch: el?el.clientHeight:0, vals, tables:document.querySelectorAll("table.vxe-table--body").length});
    })()`));
    info.vals.forEach(v=>seen.add(v));
    if(info.top===lastTop && step>0){ console.log("滚不动了，停在", info.top); break; }
    lastTop=info.top;
    if(step%3===0) console.log(`step${step} top=${info.top}/${info.max} 本屏${info.vals.length}条 累计不同${seen.size}`);
    const moved=await ev(p,`(()=>{const el=[...document.querySelectorAll("*")].filter(e=>{const s=getComputedStyle(e);return /auto|scroll/.test(s.overflowY)&&e.scrollHeight-e.clientHeight>60}).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
      if(!el)return false; const b=el.scrollTop; el.scrollTop=Math.min(el.scrollTop+Math.max(100,el.clientHeight*0.6),el.scrollHeight); return el.scrollTop!==b;})()`);
    if(!moved) { console.log("到底了 top=", lastTop); break; }
    await sleep(400);
  }
  const all=[...seen].sort();
  console.log("\n不同属性值共", all.length);
  console.log("含 prefix-icon:", seen.has("prefix-icon"), " 含 Slots:", seen.has("Slots"), " 含 tools:", seen.has("tools"));
  console.log(all.slice(0,40).join(", "));
  p.close();
})();

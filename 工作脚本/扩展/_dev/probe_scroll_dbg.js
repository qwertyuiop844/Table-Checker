"use strict";
const fs=require("fs"), path=require("path");
const { CDP } = require("./cdp");
const PORT=process.env.CDP_PORT||"9271";
const EXT=path.resolve(__dirname,"..");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function sourceFiles(){const bg=fs.readFileSync(path.join(EXT,"src","background.js"),"utf8");const m=bg.match(/const FILES\s*=\s*\[(.*?)\];/s);return [...m[1].matchAll(/"([^"]+)"/g)].map(x=>x[1]);}
const STUB=`window.chrome=window.chrome||{};window.chrome.storage=window.chrome.storage||{local:{get:()=>Promise.resolve({}),set:()=>Promise.resolve(),remove:()=>Promise.resolve()}};window.chrome.runtime={sendMessage:()=>Promise.reject(new Error("x")),onMessage:{addListener(){}},getURL:p=>p,id:"t"};`;
async function ev(p,e){const r=await p.send("Runtime.evaluate",{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.exception&&r.exceptionDetails.exception.description)||r.exceptionDetails.text);return r.result.value;}
(async()=>{
  const url=process.argv[2], steps=parseInt(process.argv[3]||"6",10);
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<80;i++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
  await sleep(4500);
  await p.send("Runtime.evaluate",{expression:STUB,sourceURL:"stub.js"});
  for(const rel of sourceFiles()){const r=await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(EXT,rel),"utf8"),sourceURL:rel});if(r.exceptionDetails)throw new Error(rel+" 注入失败");}
  for(let i=0;i<steps;i++){
    const info=JSON.parse(await ev(p,`(()=>{
      const r=__GD.scan.readPage({});
      return JSON.stringify({ok:r.ok,n:(r.orders||[]).length,head:r.info&&r.info.headerIndex,
        cols:((r.info&&r.info.columnMeta)||[]).map(c=>c.name).slice(0,6),
        warn:(r.info&&r.info.warnings||[]).slice(0,2),
        changed:r.info&&r.info.tableChanged,
        off:(r.orders&&r.orders.offscreen)||0});
    })()`));
    console.log(`step${i+1} ok=${info.ok} 行=${info.n} 表头行=${info.head} 屏外=${info.off} 换表=${info.changed} cols=${(info.cols||[]).join(",")}`);
    if((info.warn||[]).length) console.log("   warn: "+info.warn.join(" || ").slice(0,200));
    await ev(p,`(()=>{const el=[...document.querySelectorAll("*")].filter(e=>{const s=getComputedStyle(e);return /auto|scroll/.test(s.overflowY)&&e.scrollHeight-e.clientHeight>60}).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
      if(el) el.scrollTop=Math.min(el.scrollTop+Math.max(120,el.clientHeight*0.7),el.scrollHeight); return el?el.scrollTop:-1;})()`);
    await sleep(500);
  }
  p.close();
})();

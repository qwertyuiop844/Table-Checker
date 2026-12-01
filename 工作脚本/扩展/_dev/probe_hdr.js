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
  const url=process.argv[2], target=parseInt(process.argv[3]||"4",10);
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<80;i++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
  await sleep(4500);
  await p.send("Runtime.evaluate",{expression:STUB,sourceURL:"stub.js"});
  for(const rel of sourceFiles()){const r=await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(EXT,rel),"utf8"),sourceURL:rel});if(r.exceptionDetails)throw new Error(rel+" 注入失败");}
  for(let i=1;i<=target;i++){
    await ev(p,`(()=>{const el=[...document.querySelectorAll("*")].filter(e=>{const s=getComputedStyle(e);return /auto|scroll/.test(s.overflowY)&&e.scrollHeight-e.clientHeight>60}).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
      if(el) el.scrollTop=Math.min(el.scrollTop+Math.max(120,el.clientHeight*0.7),el.scrollHeight);})()`);
    await sleep(520);
  }
  const d=JSON.parse(await ev(p,`(()=>{
    const tb=[...document.querySelectorAll("table")].map(t=>{const r=t.getBoundingClientRect();
      return {cls:(t.className||"").toString().slice(0,30), y:Math.round(r.top), h:Math.round(r.height),
        thead:!!t.tHead, rows:(t.tBodies.length?[...t.tBodies].reduce((s,b)=>s+b.rows.length,0):t.rows.length),
        first:(t.rows[0]?[...t.rows[0].cells].map(c=>(c.innerText||"").replace(/\\s+/g," ").trim().slice(0,14)):[])};});
    const r=__GD.scan.readPage({});
    return JSON.stringify({tables:tb, ok:r.ok, head:r.info&&r.info.headerIndex,
      headerTexts:r.info&&r.info.headerTexts,
      el:(r.info&&r.info.el&&r.info.el.className||"").toString().slice(0,30),
      rows0:(r.orders||[]).slice(0,4).map(o=>(o.cells||[]).slice(0,6)),
      warn:(r.info&&r.info.warnings||[])});
  })()`));
  console.log("当前 scrollTop 后的表:", JSON.stringify(d.tables,null,1).slice(0,900));
  console.log("readPage ok:", d.ok, " headerIndex:", d.head, " 选中表:", d.el);
  console.log("headerTexts:", JSON.stringify(d.headerTexts));
  console.log("前 4 行:", JSON.stringify(d.rows0,null,1));
  console.log("warn:", (d.warn||[]).join(" || ").slice(0,300));
  p.close();
})();

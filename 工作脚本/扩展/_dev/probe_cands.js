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
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(process.argv[2])}`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<80;i++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
  await sleep(parseInt(process.argv[3]||"5000",10));
  await p.send("Runtime.evaluate",{expression:STUB,sourceURL:"stub.js"});
  for(const rel of sourceFiles()){const r=await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(EXT,rel),"utf8"),sourceURL:rel});if(r.exceptionDetails)throw new Error(rel+" 注入失败: "+(r.exceptionDetails.exception&&r.exceptionDetails.exception.description||""));}
  const out=JSON.parse(await ev(p,`(()=>{
    const cs=__GD.scan.collectCandidates();
    return JSON.stringify(cs.map(c=>({kind:c.kind,aux:!!c.aux,rows:(c.rows||[]).length,
      cols:(c.rows||[]).reduce((m,r)=>Math.max(m,r.length),0),
      score:Math.round(__GD.scan.scoreRows(c.rows)),
      head:(__GD.scan.pickPreferred&&[])||[],
      first:(c.rows&&c.rows[0]||[]).slice(0,4),
      el:((c.el&&c.el.className)||"").toString().slice(0,26)})));
  })()`));
  out.sort((a,b)=>b.score-a.score);
  out.forEach((c,i)=>console.log(`[${i}] ${c.kind} aux=${c.aux} 行=${c.rows} 列=${c.cols} 分=${c.score} .${c.el}\n     首行: ${JSON.stringify(c.first)}`));
  p.close();
})();

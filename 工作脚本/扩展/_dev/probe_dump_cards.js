"use strict";
const fs=require("fs"), path=require("path");
const { CDP } = require("./cdp");
const PORT=process.env.CDP_PORT||"9271";
const EXT=path.resolve(__dirname,"..");
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function sourceFiles(){const bg=fs.readFileSync(path.join(EXT,"src","background.js"),"utf8");const m=bg.match(/const FILES\s*=\s*\[(.*?)\];/s);return [...m[1].matchAll(/"([^"]+)"/g)].map(x=>x[1]);}
const STUB=`(()=>{if(window.__s)return;window.__s=1;const NS="__gdstub__:";const r=k=>{try{const v=localStorage.getItem(NS+k);return v==null?undefined:JSON.parse(v)}catch(e){}};const w=(k,v)=>{try{localStorage.setItem(NS+k,JSON.stringify(v))}catch(e){}};window.chrome=window.chrome||{};window.chrome.storage=window.chrome.storage||{};window.chrome.storage.local={get:k=>new Promise(res=>{const o={};const l=k==null?[]:(Array.isArray(k)?k:[k]);for(const x of l){const v=r(x);if(v!==undefined)o[x]=v}res(o)}),set:o=>{for(const k of Object.keys(o||{}))w(k,o[k]);return Promise.resolve()},remove:k=>{try{localStorage.removeItem(NS+k)}catch(e){}return Promise.resolve()}};window.chrome.runtime={sendMessage:()=>Promise.reject(new Error("x")),onMessage:{addListener(){}},getURL:p=>p,id:"t"};})();`;
async function ev(p,e){const r=await p.send("Runtime.evaluate",{expression:e,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error((r.exceptionDetails.exception&&r.exceptionDetails.exception.description)||r.exceptionDetails.text);return r.result.value;}
(async()=>{
  const urls=process.argv.slice(2);
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?about:blank`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<urls.length;i++){
    await p.send("Page.navigate",{url:urls[i]});
    for(let k=0;k<80;k++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
    await sleep(3000);
    await p.send("Runtime.evaluate",{expression:STUB,sourceURL:"stub.js"});
    if(i===0) await ev(p,"try{localStorage.clear()}catch(e){};true");
    for(const rel of sourceFiles()){const r=await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(EXT,rel),"utf8"),sourceURL:rel});if(r.exceptionDetails)throw new Error(rel+" 注入失败");}
    await ev(p,"__GONGDAN_ASSIST.start();true");await sleep(300);
    await ev(p,"__GONGDAN_ASSIST._scan()");await sleep(1000);
  }
  const out=await ev(p,`JSON.stringify({
    cols:(__GONGDAN_ASSIST._state.sysMeta||[]).map(c=>c.name),
    rows:__GD.preview.toOrders(__GONGDAN_ASSIST._pv()).map(r=>(r.cells||[]).map(x=>String(x==null?"":x)))
  })`);
  fs.writeFileSync("_dev/_page_douban.json", out);
  const D=JSON.parse(out);
  console.log("列:", D.cols.join(" | "));
  D.rows.forEach((r,i)=>console.log(`${String(i+1).padStart(2)} | ${[r[0],r[1],r[5],r[6],r[4]].join(" | ")}`));
  p.close();
})();

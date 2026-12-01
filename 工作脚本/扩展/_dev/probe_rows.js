/** 对比指定"属性"值在页面与台账里的原样内容 */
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
  const url=process.argv[2], xlsx=process.argv[3], names=(process.argv[4]||"prefix-icon").split(",");
  const steps=parseInt(process.argv[5]||"20",10);
  const b64=fs.readFileSync(xlsx).toString("base64");
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<80;i++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
  await sleep(4500);
  await p.send("Runtime.evaluate",{expression:STUB,sourceURL:"stub.js"});
  for(const rel of sourceFiles()){const r=await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(EXT,rel),"utf8"),sourceURL:rel});if(r.exceptionDetails)throw new Error(rel+" 注入失败");}
  await ev(p,"__GONGDAN_ASSIST.start(); true"); await sleep(500);
  await ev(p,"__GONGDAN_ASSIST._scan()");
  for(let i=0;i<steps;i++){
    const moved=await ev(p,`(()=>{const el=[...document.querySelectorAll("*")].filter(e=>{const s=getComputedStyle(e);return /auto|scroll/.test(s.overflowY)&&e.scrollHeight-e.clientHeight>60}).sort((a,b)=>(b.scrollHeight-b.clientHeight)-(a.scrollHeight-a.clientHeight))[0];
      if(!el)return false; const b=el.scrollTop; el.scrollTop=Math.min(el.scrollTop+Math.max(120,el.clientHeight*0.7),el.scrollHeight); return el.scrollTop!==b;})()`);
    if(!moved)break; await sleep(480); await ev(p,"__GONGDAN_ASSIST._scan()");
  }
  const out=await ev(p,`(async()=>{
    const B64=${JSON.stringify(b64)};
    const bin=atob(B64);const arr=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);
    const wb=await __GD.xlsx.read(arr.buffer);
    const model=__GD.workbook.modelSheet(wb.sheets.find(s=>s.state!=="hidden")||wb.sheets[0]);
    const recs=__GD.preview.toOrders(__GONGDAN_ASSIST._pv());
    const names=${JSON.stringify(names)};
    const sys=recs.filter(r=>names.includes(String((r.cells||[])[0]||"").trim())).map(r=>(r.cells||[]).map(c=>String(c==null?"":c)));
    const led=model.records.filter(r=>names.includes(String(r.cells[0]||"").trim())).map(r=>({row:r.rowIndex, cells:r.cells.map(c=>String(c==null?"":c))}));
    return JSON.stringify({sys,led,total:recs.length,uniqueLed:new Set(model.records.map(r=>r.cells.map(c=>String(c==null?"":c)).join("|"))).size});
  })()`);
  const d=JSON.parse(out);
  console.log("累计", d.total, " 台账唯一行", d.uniqueLed);
  names.forEach(n=>{
    console.log("\n== 属性 = " + n);
    d.sys.filter(s=>s[0]===n).forEach((s,i)=>console.log("  网页" + (i+1) + ": " + JSON.stringify(s)));
    d.led.filter(l=>l.cells[0]===n).forEach((l,i)=>console.log("  台账" + (i+1) + " (r" + l.row + "): " + JSON.stringify(l.cells)));
  });
  p.close();
})();

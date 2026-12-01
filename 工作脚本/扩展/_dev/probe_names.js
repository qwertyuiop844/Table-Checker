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
  const url=process.argv[2], xlsx=process.argv[3];
  const b64=fs.readFileSync(xlsx).toString("base64");
  const t=await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(url)}`,{method:"PUT"})).json();
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");await p.send("Page.enable");
  for(let i=0;i<80;i++){if((await ev(p,"document.readyState").catch(()=>""))==="complete")break;await sleep(150);}
  await sleep(5500);
  await p.send("Runtime.evaluate",{expression:STUB,sourceURL:"stub.js"});
  for(const rel of sourceFiles()){const r=await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(EXT,rel),"utf8"),sourceURL:rel});if(r.exceptionDetails)throw new Error(rel+" 注入失败");}
  const out=JSON.parse(await ev(p,`(async()=>{
    const B64=${JSON.stringify(b64)};
    const bin=atob(B64);const arr=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++)arr[i]=bin.charCodeAt(i);
    const wb=await __GD.xlsx.read(arr.buffer);
    const model=__GD.workbook.modelSheet(wb.sheets.find(s=>s.state!=="hidden")||wb.sheets[0]);
    const page=__GD.scan.readPage({});
    return JSON.stringify({sys:(page.orders||[]).map(o=>String((o.cells||[])[0]||"").trim()),
      led:model.records.map(r=>String(r.cells[0]||"").trim())});
  })()`));
  const S=new Set(out.sys), L=new Set(out.led);
  console.log("页面", out.sys.length, "条 / 台账", out.led.length, "条");
  console.log("只在页面:", out.sys.filter(x=>!L.has(x)).join(" | ")||"无");
  console.log("只在台账:", out.led.filter(x=>!S.has(x)).join(" | ")||"无");
  p.close();
})();

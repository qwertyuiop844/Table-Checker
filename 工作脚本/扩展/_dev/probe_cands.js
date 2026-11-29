const fs=require("fs"),path=require("path");const {CDP}=require("./cdp");
const SRC=path.join(__dirname,"..","src");
const FILES=["core/normalize.js","core/ledger.js","core/columns.js","page/scan.js"];
(async()=>{
  const port=process.argv[2]||9231, frag=process.argv[3]||"";
  const list=await(await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const tab=list.find(x=>x.type==="page"&&x.url.includes(frag));
  const p=await new CDP(tab.webSocketDebuggerUrl).connect();
  await p.send("Runtime.enable");
  for(const f of FILES){ await p.send("Runtime.evaluate",{expression:fs.readFileSync(path.join(SRC,f),"utf8"),returnByValue:true}); }
  const expr=`(()=>{
    const cs=__GD.scan.collectCandidates();
    return JSON.stringify(cs.map((c,i)=>({i,kind:c.kind,stitched:!!c.stitched,rows:c.rows.length,
      cols:Math.max(...c.rows.map(r=>r.length)),
      score:+__GD.scan.scoreRows(c.rows).toFixed(1),
      firstCol:c.rows[0]?'['+c.rows[0].slice(0,3).join('|')+']':'',
      r1:c.rows[1]?c.rows[1].slice(0,3).join('|').slice(0,60):''
    })),null,0);})()`;
  const r=await p.send("Runtime.evaluate",{expression:expr,returnByValue:true});
  if(r.exceptionDetails) console.log(JSON.stringify(r.exceptionDetails).slice(0,400));
  else console.log(r.result.value);
  process.exit(0);
})();

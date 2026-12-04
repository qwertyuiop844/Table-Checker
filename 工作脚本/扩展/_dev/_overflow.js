const {CDP}=require('./cdp');
(async()=>{
  const tabs=await (await fetch('http://127.0.0.1:9251/json/list')).json();
  const t=tabs.find(x=>x.type==='page');
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send('Runtime.enable');await p.send('Page.enable');
  await p.send('Page.navigate',{url:process.argv[2]});await new Promise(r=>setTimeout(r,1600));
  await p.send('Emulation.setDeviceMetricsOverride',{width:420,height:880,deviceScaleFactor:1,mobile:false});
  await new Promise(r=>setTimeout(r,600));
  const r=await p.send('Runtime.evaluate',{returnByValue:true,expression:`
    (()=>{
      const W=document.documentElement.clientWidth;
      const out={vw:W, scrollW:document.documentElement.scrollWidth, wide:[]};
      document.querySelectorAll('body *').forEach(e=>{
        const b=e.getBoundingClientRect();
        if(b.right>W+2 && b.width>W*0.5) out.wide.push([e.tagName+'.'+(e.className||''), Math.round(b.width), Math.round(b.left)]);
      });
      out.wide=out.wide.slice(0,12);
      return out;
    })()
  `});
  console.log(JSON.stringify(r.result.value,null,1));
  p.close();
})().catch(e=>{console.error(e.message);process.exit(1)});

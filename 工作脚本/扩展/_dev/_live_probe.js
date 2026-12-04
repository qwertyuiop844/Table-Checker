const {CDP}=require('./cdp');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const url=process.argv[2];
  const tabs=await (await fetch('http://127.0.0.1:9251/json/list')).json();
  const t=tabs.find(x=>x.type==='page');
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  const errs=[];
  await p.send('Runtime.enable');await p.send('Page.enable');
  p.on('Runtime.exceptionThrown',e=>errs.push('EXC '+(e.exceptionDetails&&e.exceptionDetails.text)+' '+((e.exceptionDetails.exception||{}).description||'').slice(0,120)));
  p.on('Runtime.consoleAPICalled',e=>{ if(e.type==='error') errs.push('ERR '+(e.args||[]).map(a=>a.value||a.description||'').join(' ').slice(0,140)); });
  await p.send('Page.navigate',{url});
  await sleep(9000);
  const r=await p.send('Runtime.evaluate',{returnByValue:true,expression:`
    (()=>{
      const f=document.getElementById('sys');
      const w=f&&f.contentWindow;
      const A=w&&w.__GONGDAN_ASSIST;
      return {
        frameSrc: f? f.getAttribute('src'):null,
        readyState: f? (f.contentDocument||{}).readyState : null,
        keys: A? Object.keys(A).length : 0,
        ver: A? A.version : null,
        boot: (document.getElementById('boot')||{}).className,
        innerText: w? (w.document.body.innerText||'').slice(0,80) : null,
        errs: ${JSON.stringify(errs)}.length
      };
    })()
  `});
  console.log(JSON.stringify(r.result.value,null,1));
  console.log('CONSOLE:', errs.slice(0,6));
  p.close();
})().catch(e=>{console.error(e.message);process.exit(1)});

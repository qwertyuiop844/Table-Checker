const {CDP}=require('./cdp');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
  const tabs=await (await fetch('http://127.0.0.1:9251/json/list')).json();
  const t=tabs.find(x=>x.type==='page');
  const p=await new CDP(t.webSocketDebuggerUrl).connect();
  const errs=[];
  await p.send('Runtime.enable');await p.send('Page.enable');await p.send('Log.enable').catch(()=>{});
  p.on('Runtime.exceptionThrown',e=>errs.push('EXC '+(e.exceptionDetails&&e.exceptionDetails.text)));
  p.on('Runtime.consoleAPICalled',e=>{ if(e.type==='error') errs.push('ERR '+(e.args||[]).map(a=>a.value||a.description||'').join(' ').slice(0,160)); });
  p.on('Log.entryAdded',e=>{ if(e.entry.level==='error') errs.push('LOG '+e.entry.text.slice(0,160)); });
  for (const u of process.argv.slice(2)) {
    errs.length=0;
    await p.send('Page.navigate',{url:u});
    await sleep(2600);
    console.log(u.replace('http://127.0.0.1:8770',''), errs.length? errs.slice(0,4): 'clean');
  }
  p.close();
})().catch(e=>{console.error(e.message);process.exit(1)});

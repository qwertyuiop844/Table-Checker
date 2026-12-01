const { CDP } = require("./cdp");
(async () => {
  const url = "https://book.douban.com/tag/%E5%B0%8F%E8%AF%B4?start=0&type=T";
  const t = await (await fetch(`http://127.0.0.1:9271/json/new?${encodeURIComponent(url)}`, { method: "PUT" })).json();
  const p = await new CDP(t.webSocketDebuggerUrl).connect();
  await p.send("Page.enable"); await p.send("Runtime.enable");
  const ev = async e => {
    const r = await p.send("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true });
    return r.exceptionDetails ? "ERR: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text) : r.result.value;
  };
  await new Promise(r => setTimeout(r, 4000));
  console.log("title:", await ev("document.title"));
  console.log("li.subject-item:", await ev("document.querySelectorAll('li.subject-item').length"));
  console.log("ul.subject-list :", await ev("document.querySelectorAll('ul.subject-list').length"));
  // 卡片内各字段能否取出
  const one = await ev(`(()=>{const li=document.querySelector('li.subject-item');if(!li)return '无卡片';
    const g=(s)=>{const e=li.querySelector(s);return e?(e.textContent||'').replace(/\\s+/g,' ').trim():null};
    return JSON.stringify({title:(li.querySelector('h2 a')||{}).title||g('h2'),pub:g('.pub'),rating:g('.rating_nums'),pl:g('.pl'),brief:g('p')?g('p').slice(0,30):null,paper:g('.buy-info'),children:li.children.length})})()`);
  console.log("第一张卡片:", one);
  // 分页器
  console.log("分页器:", await ev(`(()=>{const s=document.querySelector('.paginator, .pager, #paginator');return s?s.className+' | '+(s.innerText||'').replace(/\\s+/g,' ').slice(0,60):'无'})()`));
  p.close();
})();

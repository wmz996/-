import { chromium } from 'playwright-core';
const b = await chromium.launch({ executablePath:'/opt/pplx-chromium/chrome', args:['--no-sandbox'] });
const c = await b.newContext({ viewport:{width:390,height:844}, deviceScaleFactor:2, isMobile:true, hasTouch:true, locale:'zh-CN' });
const p = await c.newPage();
const errs=[]; p.on('pageerror',e=>errs.push(e.message)); p.on('console',m=>{if(m.type()==='error')errs.push(m.text())});
await p.goto('https://wmz996.github.io/-/', {waitUntil:'networkidle', timeout:30000});
await p.waitForTimeout(1500);
const info = await p.evaluate(async () => {
  const reg = await navigator.serviceWorker.getRegistration();
  return {
    title: document.title,
    sw: !!reg,
    tabs: [...document.querySelectorAll('.tab')].map(t=>t.textContent.trim()),
    stat: document.querySelector('#topStat').textContent,
    manifest: !!document.querySelector('link[rel=manifest]'),
    overflow: document.documentElement.scrollWidth - innerWidth
  };
});
console.log(info, 'errors:', errs);
await p.screenshot({path:'test/shots/live.png'});
await b.close();

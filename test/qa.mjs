// 自动排版体检：溢出、重叠、文字截断、对比度、底部遮挡
import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';

const PORT = 8766;
const root = new URL('..', import.meta.url).pathname;
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 800));

const browser = await chromium.launch({ executablePath: '/opt/pplx-chromium/chrome', args: ['--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, locale: 'zh-CN' });
const page = await ctx.newPage();
await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });

// 造点数据，让页面有内容
await page.click('.tab[data-go="more"]');
await page.click('#demoBtn');
await page.waitForTimeout(300);
await page.click('.tab[data-go="inbox"]');
await page.locator('#inboxList .item input[type=checkbox]').nth(0).check();
await page.locator('#inboxList .item input[type=checkbox]').nth(1).check();

const audit = async (name, rootSel = 'body') => {
  const res = await page.evaluate((rootSel) => {
    const root = document.querySelector(rootSel) || document.body;
    const out = { overflowX: [], overlaps: [], clipped: [], contrast: [], covered: [] };
    const vw = innerWidth;
    const vis = el => {
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    // 1 横向溢出
    root.querySelectorAll('*').forEach(el => {
      if (!vis(el)) return;
      const r = el.getBoundingClientRect();
      if (r.right > vw + 1.5 && !el.closest('.chips')) out.overflowX.push(`${el.tagName}.${el.className}=${Math.round(r.right)}`);
    });
    // 2 可点元素重叠
    const taps = [...root.querySelectorAll('button,input,select,textarea,.item')].filter(vis)
      .filter(el => !el.closest('.tabbar,.batchbar') && !el.classList.contains('quick-fab'));
    for (let i = 0; i < taps.length; i++) {
      for (let j = i + 1; j < taps.length; j++) {
        const a = taps[i], b = taps[j];
        if (a.contains(b) || b.contains(a)) continue;
        const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
        const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
        const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
        if (ox > 3 && oy > 3) out.overlaps.push(`${a.tagName}.${a.className}|${b.tagName}.${b.className} ${Math.round(ox)}x${Math.round(oy)}`);
      }
    }
    // 3 文字被裁
    root.querySelectorAll('.card, .item, .quota, .picked li, .tabbar, .batchbar, .btn, .chip').forEach(el => {
      if (!vis(el)) return;
      const s = getComputedStyle(el);
      if (s.overflow === 'hidden' || s.textOverflow === 'ellipsis') return;
      if (el.scrollHeight - el.clientHeight > 2 && el.clientHeight > 0) {
        out.clipped.push(`${el.tagName}.${el.className} h=${el.clientHeight}/${el.scrollHeight}`);
      }
      if (el.scrollWidth - el.clientWidth > 2) out.clipped.push(`${el.tagName}.${el.className} w=${el.clientWidth}/${el.scrollWidth}`);
    });
    // 4 对比度
    const lum = c => {
      const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const parse = s => {
      const m = s.match(/rgba?\(([^)]+)\)/);
      if (!m) return null;
      const p = m[1].split(',').map(Number);
      return { c: p.slice(0, 3), a: p.length > 3 ? p[3] : 1 };
    };
    const bgOf = el => {
      let n = el;
      while (n && n !== document.documentElement) {
        const b = parse(getComputedStyle(n).backgroundColor);
        if (b && b.a > 0.5) return b.c;
        n = n.parentElement;
      }
      return [18, 16, 14];
    };
    const seen = new Set();
    root.querySelectorAll('span,p,h1,h2,h3,label,button,div.txt,.time,.hint').forEach(el => {
      if (!vis(el)) return;
      const own = [...el.childNodes].filter(n => n.nodeType === 3 && n.textContent.trim()).map(n => n.textContent.trim()).join(' ');
      if (!own) return;
      const s = getComputedStyle(el);
      const fg = parse(s.color); if (!fg) return;
      const bg = bgOf(el);
      const L1 = lum(fg.c), L2 = lum(bg);
      const ratio = (Math.max(L1, L2) + 0.05) / (Math.min(L1, L2) + 0.05);
      const size = parseFloat(s.fontSize);
      const need = size >= 18.66 || (size >= 14 && +s.fontWeight >= 600) ? 3 : 4.5;
      if (ratio < need) {
        const key = s.color + '|' + Math.round(ratio * 10);
        if (seen.has(key)) return;
        seen.add(key);
        out.contrast.push(`${own.slice(0, 12)} ${s.color} on rgb(${bg}) = ${ratio.toFixed(2)} (需 ${need})`);
      }
    });
    // 5 底部遮挡
    scrollTo(0, document.body.scrollHeight);
    const bar = document.querySelector('.batchbar:not([hidden])') || document.querySelector('.tabbar');
    const br = bar ? bar.getBoundingClientRect() : null;
    const cards = [...document.querySelectorAll('.view:not([hidden]) .card, .view:not([hidden]) .item')];
    const last = cards.filter(el => el.getBoundingClientRect().bottom < innerHeight * 2).pop() || cards.pop();
    if (br && last) {
      const r = last.getBoundingClientRect();
      if (r.bottom > br.top - 4) out.covered.push(`底部内容 ${last.className} 距栏顶还差 ${Math.round(r.bottom - br.top)}px`);
    }
    scrollTo(0, 0);
    return out;
  }, rootSel);
  console.log('\n== ' + name + ' ==');
  for (const [k, v] of Object.entries(res)) {
    if (v.length) console.log(` ${k} (${v.length}):\n   - ` + [...new Set(v)].slice(0, 8).join('\n   - '));
  }
  if (!Object.values(res).some(v => v.length)) console.log(' 干净');
};

for (const v of ['inbox', 'capture', 'compose', 'more']) {
  await page.click(`.tab[data-go="${v}"]`);
  await page.waitForTimeout(250);
  await audit(v);
}

// 批量条上的弹层
await page.click('.tab[data-go="inbox"]');
await page.waitForTimeout(250);
await page.click('#batchbar [data-batch="collapse"]');
await page.waitForTimeout(300);
await audit('dialog', 'dialog.sheet');
await page.locator('dialog.sheet .sheet-acts button').last().click();
await page.waitForTimeout(200);
await page.evaluate(() => { const S = window.__sl.S; S.picked = []; window.__sl.renderAll(); });
await page.waitForTimeout(200);

// 快速收拢面板
await page.click('#quickFab');
await page.waitForTimeout(250);
await audit('quick-panel', '.quick-panel');
await page.click('#quickClose');

// 矮屏体检
await page.setViewportSize({ width: 320, height: 568 });
for (const v of ['inbox', 'compose']) {
  await page.click(`.tab[data-go="${v}"]`);
  await page.waitForTimeout(250);
  await audit(v + '@320x568');
}

await browser.close();
srv.kill();

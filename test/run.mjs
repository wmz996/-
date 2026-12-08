import { chromium } from 'playwright-core';
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PORT = 8765;
const root = new URL('..', import.meta.url).pathname;
const srv = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], { cwd: root, stdio: 'ignore' });
await new Promise(r => setTimeout(r, 800));

const errors = [];
const browser = await chromium.launch({
  executablePath: '/opt/pplx-chromium/chrome',
  args: ['--no-sandbox', '--disable-dev-shm-usage']
});
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  locale: 'zh-CN',
  permissions: ['clipboard-read', 'clipboard-write']
});
const page = await ctx.newPage();
page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
page.on('pageerror', e => errors.push('pageerror: ' + e.message));

const step = async (name, fn) => {
  try { await fn(); console.log('  ok  ' + name); }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + e.message); process.exitCode = 1; }
};

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });

await step('无横向溢出', async () => {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  if (o.sw > o.iw + 1) throw new Error(`scrollWidth ${o.sw} > ${o.iw}`);
});

await step('示例数据入库', async () => {
  await page.click('.tab[data-go="more"]');
  await page.click('#demoBtn');
  await page.waitForTimeout(400);
  await page.click('.tab[data-go="inbox"]');
  const n = await page.locator('#inboxList .item').count();
  if (n !== 3) throw new Error('items=' + n);
  const stat = await page.textContent('#topStat');
  console.log('      ' + stat);
});

await step('勾选出现批量条', async () => {
  const boxes = page.locator('#inboxList .item input[type=checkbox]');
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await page.waitForTimeout(150);
  if (await page.locator('#batchbar').isHidden()) throw new Error('batchbar hidden');
  console.log('      ' + await page.textContent('#batchInfo'));
});

await step('合成含两份内容', async () => {
  await page.click('#batchGo');
  await page.waitForTimeout(250);
  const out = await page.inputValue('#out');
  if (!out.includes('交叉核验')) throw new Error('模板指令缺失');
  const n = (out.match(/【(ChatGPT|Claude|Grok)/g) || []).length;
  if (n !== 2) throw new Error('内容块数量=' + n);
  if (!/第\s*\d/.test(out) && !/【/.test(out)) throw new Error('格式不对');
  console.log('      ' + await page.textContent('#outStat'));
});

await step('换模板生效', async () => {
  await page.selectOption('#tpl', 'relay');
  await page.waitForTimeout(200);
  const out = await page.inputValue('#out');
  if (!out.includes('接着回答我最后的问题')) throw new Error('relay 未套用');
  await page.selectOption('#tpl', 'verify');
});

await step('缩小上限后自动分段', async () => {
  await page.fill('#chunkSize', '300');
  await page.waitForTimeout(400);
  const stat = await page.textContent('#outStat');
  if (!/· [2-9]\d* 段/.test(stat.replace(/,/g, ''))) throw new Error('stat=' + stat);
  if (await page.locator('#partsCard').isHidden()) throw new Error('分段区没出现');
  console.log('      ' + stat + ' / ' + await page.textContent('#partsTag'));
  await page.fill('#chunkSize', '3000');
  await page.waitForTimeout(400);
});

await step('复制全文进剪贴板', async () => {
  await page.click('#copyOut');
  await page.waitForTimeout(200);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  if (clip.length < 100) throw new Error('clip len ' + clip.length);
});

await step('分享参数自动填入', async () => {
  const p2 = await ctx.newPage();
  await p2.goto(`http://127.0.0.1:${PORT}/?text=${encodeURIComponent('从电报私密频道分享出来的文字')}&title=t`);
  await p2.waitForTimeout(400);
  const v = await p2.inputValue('#capText');
  if (!v.includes('电报私密频道')) throw new Error('share 未填入: ' + v);
  await p2.close();
});

await step('额度扣减', async () => {
  await page.click('.tab[data-go="more"]');
  const before = await page.textContent('.quota .num');
  await page.click('.quota button[aria-label="记一次"]');
  await page.waitForTimeout(150);
  const after = await page.textContent('.quota .num');
  if (before === after) throw new Error('没变化');
  console.log('      ' + before.trim() + ' → ' + after.trim());
});


await step('刷新后数据仍在', async () => {
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(500);
  const n = await page.locator('#inboxList .item').count();
  if (n !== 3) throw new Error('reload 后 ' + n + ' 条');
});

await step('行内编辑保存', async () => {
  const card = page.locator('#inboxList .item').first();
  await card.locator('button', { hasText: '编辑' }).click();
  const ta = card.locator('textarea');
  await ta.fill('改过的内容 ABC');
  await card.locator('button', { hasText: '保存' }).click();
  await page.waitForTimeout(400);
  const t = await page.locator('#inboxList .item .txt').first().textContent();
  if (!t.includes('ABC')) throw new Error('没保存: ' + t.slice(0, 20));
});

await step('删除进回收站并可恢复', async () => {
  const before = await page.locator('#inboxList .item').count();
  await page.locator('#inboxList .item').first().locator('button', { hasText: '删' }).click();
  await page.waitForTimeout(400);
  const after = await page.locator('#inboxList .item').count();
  if (after !== before - 1) throw new Error('删除没生效');
  await page.click('.tab[data-go="more"]');
  await page.locator('#trashList button', { hasText: '恢复' }).first().click();
  await page.waitForTimeout(400);
  await page.click('.tab[data-go="inbox"]');
  const back = await page.locator('#inboxList .item').count();
  if (back !== before) throw new Error('恢复失败 ' + back);
});

await step('manifest 可解析', async () => {
  const m = await page.evaluate(() => fetch('./manifest.webmanifest').then(r => r.json()));
  if (!m.share_target || m.share_target.method !== 'GET') throw new Error('manifest 缺 share_target');
  if (!m.icons || m.icons.length < 2) throw new Error('manifest 缺图标');
});

// 截图
fs.mkdirSync(root + 'test/shots', { recursive: true });
const shot = async (name) => {
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${root}test/shots/${name}.png`, fullPage: false });
};
await page.click('.tab[data-go="inbox"]'); await shot('1-inbox');
await page.click('.tab[data-go="capture"]'); await shot('2-capture');
await page.click('.tab[data-go="compose"]'); await shot('3-compose');
await page.click('.tab[data-go="more"]'); await shot('4-more');

// 检查可点区域尺寸
const small = await page.evaluate(() => {
  const bad = [];
  document.querySelectorAll('button').forEach(b => {
    if (b.offsetParent === null) return;
    const r = b.getBoundingClientRect();
    if (r.height < 28 || r.width < 24) bad.push(`${b.textContent.trim().slice(0, 10)}=${Math.round(r.width)}x${Math.round(r.height)}`);
  });
  return bad;
});
if (small.length) { console.log('  小按钮: ' + small.join(', ')); }

console.log(errors.length ? '控制台错误:\n' + errors.join('\n') : '无控制台错误');
await browser.close();
srv.kill();

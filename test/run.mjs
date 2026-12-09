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

const countItems = () => page.locator('#inboxList .item').count();
const goInbox = async () => { await page.click('.tab[data-go="inbox"]'); await page.waitForTimeout(150); };

await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'networkidle' });

await step('无横向溢出', async () => {
  const o = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  if (o.sw > o.iw + 1) throw new Error(`scrollWidth ${o.sw} > ${o.iw}`);
});

await step('示例数据入库', async () => {
  await page.click('.tab[data-go="more"]');
  await page.click('#demoBtn');
  await page.waitForTimeout(400);
  await goInbox();
  const n = await countItems();
  if (n !== 3) throw new Error('items=' + n);
  console.log('      ' + await page.textContent('#topStat'));
});

await step('勾选出现批量条，且悬浮按钮不挡按钮', async () => {
  const boxes = page.locator('#inboxList .item input[type=checkbox]');
  await boxes.nth(0).check();
  await boxes.nth(1).check();
  await page.waitForTimeout(150);
  if (await page.locator('#batchbar').isHidden()) throw new Error('batchbar hidden');
  console.log('      ' + await page.textContent('#batchInfo'));
  const covered = await page.evaluate(() => {
    const b = document.querySelector('#batchGo').getBoundingClientRect();
    const f = document.querySelector('#quickFab');
    if (getComputedStyle(f).display === 'none') return false;
    const r = f.getBoundingClientRect();
    return !(r.right < b.left || r.left > b.right || r.bottom < b.top || r.top > b.bottom);
  });
  if (covered) throw new Error('悬浮按钮盖住了批量按钮');
});

await step('批量条能进合成', async () => {
  await page.click('#batchGo');
  await page.waitForTimeout(250);
  if (await page.locator('#view-compose').isHidden()) throw new Error('没切到合成');
});

await step('互验模板含两份内容', async () => {
  await page.selectOption('#tpl', 'verify');
  await page.waitForTimeout(250);
  const out = await page.inputValue('#out');
  if (!out.includes('交叉核验')) throw new Error('模板指令缺失');
  const n = (out.match(/【第 \d+ 条】/g) || []).length;
  if (n !== 2) throw new Error('内容块数量=' + n);
  console.log('      ' + await page.textContent('#outStat'));
});

await step('换模板生效', async () => {
  await page.selectOption('#tpl', 'relay');
  await page.waitForTimeout(250);
  const out = await page.inputValue('#out');
  if (!out.includes('接着回答我最后的问题')) throw new Error('relay 未套用');
});

await step('缩小上限后自动分段', async () => {
  await page.fill('#chunkSize', '300');
  await page.waitForTimeout(450);
  const stat = await page.textContent('#outStat');
  if (!/· [2-9]\d* 段/.test(stat.replace(/,/g, ''))) throw new Error('stat=' + stat);
  if (await page.locator('#partsCard').isHidden()) throw new Error('分段区没出现');
  console.log('      ' + stat);
  await page.fill('#chunkSize', '3000');
  await page.waitForTimeout(350);
});

await step('复制全文进剪贴板', async () => {
  await page.click('#copyOut');
  await page.waitForTimeout(250);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  if (clip.length < 100) throw new Error('clip len ' + clip.length);
});

await step('复制不截断：五万字整段进剪贴板', async () => {
  const id = await page.evaluate(async () => {
    const body = '这是一段用来验证复制上限的长文本，'.repeat(4000);
    const it = await window.__sl.createItem({ text: body, source: 'Claude' });
    window.__sl.S.picked = [it.id];
    window.__sl.renderAll();
    return it.id;
  });
  await page.waitForTimeout(300);
  await page.click('#copyOut');
  await page.waitForTimeout(400);
  const r = await page.evaluate(() => navigator.clipboard.readText().then(t => ({ len: t.length })));
  if (r.len < 40000) throw new Error('只复制了 ' + r.len + ' 字');
  console.log('      剪贴板 ' + r.len + ' 字');
  await page.evaluate(async id => {
    const S = window.__sl.S;
    const it = S.items.find(i => i.id === id);
    await window.__sl.updateItem(it, { deleted: true, deletedAt: Date.now() });
    S.picked = [];
    window.__sl.renderAll();
  }, id);
});

await step('自定义模板能就地改', async () => {
  await page.evaluate(() => {
    const S = window.__sl.S;
    S.picked = [S.items.filter(i => !i.deleted)[0].id];
    window.__sl.renderAll();
  });
  await page.waitForTimeout(250);
  await page.selectOption('#tpl', 'custom');
  await page.waitForTimeout(200);
  if (await page.locator('#customWrap').isHidden()) throw new Error('自定义编辑器没出现');
  await page.fill('#customTpl', '开头\n{{blocks}}\n结尾：{{extra}}');
  await page.fill('#extra', '补一句');
  await page.waitForTimeout(600);
  const out = await page.inputValue('#out');
  if (!out.startsWith('开头') || !out.includes('结尾：补一句')) throw new Error('模板没生效: ' + out.slice(0, 20));
  await page.selectOption('#tpl', 'merge');
  await page.waitForTimeout(200);
});

await step('分享链接自动入库', async () => {
  const before = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted).length);
  const p2 = await ctx.newPage();
  await p2.goto(`http://127.0.0.1:${PORT}/?text=${encodeURIComponent('从电报私密频道分享出来的文字')}&title=t`);
  await p2.waitForTimeout(700);
  const after = await p2.evaluate(() => window.__sl.S.items.filter(i => !i.deleted).length);
  const has = await p2.evaluate(() => window.__sl.S.items.some(i => i.text.includes('电报私密频道')));
  if (!has || after !== before + 1) throw new Error(`before=${before} after=${after} has=${has}`);
  await p2.close();
});

await step('额度扣减', async () => {
  await page.click('.tab[data-go="more"]');
  const before = await page.textContent('.quota .num');
  await page.click('.quota button[aria-label="记一次"]');
  await page.waitForTimeout(200);
  const after = await page.textContent('.quota .num');
  if (before === after) throw new Error('没变化');
});

await step('刷新后数据仍在', async () => {
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(700);
  await goInbox();
  const n = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted).length);
  const hasShare = await page.evaluate(() => window.__sl.S.items.some(i => i.text.includes('电报私密频道')));
  if (n < 4 || !hasShare) throw new Error(`reload 后 ${n} 条，分享内容在=${hasShare}`);
  console.log('      ' + n + ' 条');
});

await step('行内编辑保存（含标签）', async () => {
  const card = page.locator('#inboxList .item').first();
  await card.locator('button', { hasText: '编辑' }).click();
  await card.locator('textarea').fill('改过的内容 ABC');
  await card.locator('input[placeholder^="标签"]').fill('测试 改过');
  await card.locator('button', { hasText: '保存' }).click();
  await page.waitForTimeout(500);
  const t = await page.locator('#inboxList .item .txt').first().textContent();
  if (!t.includes('ABC')) throw new Error('没保存: ' + t.slice(0, 20));
  const tags = await page.locator('#tagChips .chip').allTextContents();
  if (!tags.some(t => t.includes('测试'))) throw new Error('标签没存: ' + tags.join(','));
});

await step('按标签筛选', async () => {
  await page.locator('#tagChips .chip', { hasText: '测试' }).click();
  await page.waitForTimeout(300);
  const n = await countItems();
  if (n !== 1) throw new Error('筛选后 ' + n + ' 条');
  await page.locator('#tagChips .chip', { hasText: '测试' }).click();
  await page.waitForTimeout(200);
});

await step('重复内容会先问一句', async () => {
  await page.click('.tab[data-go="capture"]');
  await page.fill('#capText', '改过的内容 ABC');
  await page.click('#capSave');
  await page.waitForTimeout(400);
  const dlg = page.locator('dialog.sheet');
  if (!(await dlg.isVisible())) throw new Error('没弹重复提示');
  await dlg.locator('button', { hasText: '跳到已有的' }).click();
  await page.waitForTimeout(400);
  await goInbox();
  const n = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted).length);
  console.log('      条目数仍是 ' + n);
});

await step('OCR 结果能存进收件箱', async () => {
  await page.click('.tab[data-go="capture"]');
  await page.fill('#ocrOut', '截图识别出来的一段话，用来验证保存按钮。');
  await page.fill('#ocrSpeaker', '截图');
  await page.click('#ocrSave');
  await page.waitForTimeout(500);
  const has = await page.evaluate(() => window.__sl.S.items.some(i => i.text.includes('截图识别出来')));
  if (!has) throw new Error('没入库');
});

await step('批量并成一条', async () => {
  await page.click('.tab[data-go="inbox"]');
  await page.waitForTimeout(200);
  await page.evaluate(() => {
    const S = window.__sl.S;
    S.picked = S.items.filter(i => !i.deleted).slice(0, 2).map(i => i.id);
    window.__sl.renderAll();
  });
  await page.waitForTimeout(300);
  if (await page.locator('#batchbar').isHidden()) throw new Error('批量条没出来');
  await page.click('#batchbar [data-batch="collapse"]');
  await page.waitForTimeout(300);
  const dlg = page.locator('dialog.sheet');
  if (!(await dlg.isVisible())) throw new Error('没弹合并确认');
  await dlg.locator('button', { hasText: '并成一条' }).click();
  await page.waitForTimeout(800);
  const has = await page.evaluate(() => window.__sl.S.items.some(i => i.source === '合并' && !i.deleted));
  if (!has) throw new Error('没生成合并条目');
});

await step('查重并合并', async () => {
  await page.evaluate(async () => {
    for (let i = 0; i < 2; i++) {
      await window.__sl.createItem({ text: '这是一段完全相同的、用来查重的文字。', source: '查重' });
    }
    window.__sl.renderAll();
  });
  await page.click('.tab[data-go="more"]');
  await page.waitForTimeout(200);
  await page.click('#dedupeBtn');
  await page.waitForTimeout(300);
  const dlg = page.locator('dialog.sheet');
  if (!(await dlg.isVisible())) throw new Error('没弹查重确认');
  await dlg.locator('button', { hasText: '合并' }).click();
  await page.waitForTimeout(800);
  const n = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted && i.text.includes('查重的文字')).length);
  if (n !== 1) throw new Error('还剩 ' + n + ' 条');
});

await step('导入先扫描再合并', async () => {
  const existingId = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted)[0].id);
  const payload = {
    app: 'shoulong', version: 2,
    items: [
      { id: 'import-new-1', text: '从旧手机导入的一条内容', source: 'Claude', createdAt: Date.now() - 1e4, updatedAt: Date.now() - 1e4 },
      { id: existingId, text: '本地旧文本', source: 'ChatGPT', createdAt: Date.now() - 2e4, updatedAt: Date.now() - 2e4 }
    ]
  };
  fs.writeFileSync('/tmp/backup-test.json', JSON.stringify(payload));
  await page.setInputFiles('#impFile', '/tmp/backup-test.json');
  await page.waitForTimeout(500);
  const dlg = page.locator('dialog.sheet');
  if (!(await dlg.isVisible())) throw new Error('没弹导入预览');
  const body = await dlg.textContent();
  if (!body.includes('新增 1')) throw new Error('预览数字不对: ' + body.slice(0, 60));
  await dlg.locator('button', { hasText: '合并' }).click();
  await page.waitForTimeout(800);
  const has = await page.evaluate(() => window.__sl.S.items.some(i => i.text.includes('旧手机导入')));
  if (!has) throw new Error('导入没生效');
});

await step('一条拆成多条', async () => {
  const before = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted).length);
  await page.evaluate(async () => {
    await window.__sl.createItem({
      text: [
        '第一段：甲。' + '甲段内容重复填充，让它够长，足以通过按空行拆分的阈值。'.repeat(5),
        '第二段：乙。' + '乙段内容重复填充，让它够长，足以通过按空行拆分的阈值。'.repeat(5),
        '第三段：丙。' + '丙段内容重复填充，让它够长，足以通过按空行拆分的阈值。'.repeat(5)
      ].join('\n\n'),
      source: '合并'
    });
    window.__sl.renderAll();
  });
  await goInbox();
  const card = page.locator('#inboxList .item').first();
  await card.locator('button', { hasText: '拆分' }).click();
  await page.waitForTimeout(300);
  const dlg = page.locator('dialog.sheet');
  if (!(await dlg.isVisible())) throw new Error('没弹拆分确认');
  await dlg.locator('button', { hasText: '拆成' }).click();
  await page.waitForTimeout(700);
  const after = await page.evaluate(() => window.__sl.S.items.filter(i => !i.deleted).length);
  if (after <= before) throw new Error(`拆分前 ${before} 条，后 ${after} 条`);
});

await step('大量条目分页显示', async () => {
  await page.evaluate(async () => {
    for (let i = 0; i < 70; i++) {
      await window.__sl.createItem({ text: '批量条目 ' + i + ' 的内容，用来测试分页。', source: '批量' });
    }
    window.__sl.renderAll();
  });
  await page.waitForTimeout(600);
  await goInbox();
  const shown = await countItems();
  if (shown > 70) throw new Error('一页渲染过多: ' + shown);
  if (await page.locator('#loadMore').isHidden()) throw new Error('没有「显示更多」');
  await page.click('#loadMore');
  await page.waitForTimeout(400);
  const more = await countItems();
  if (more <= shown) throw new Error('点加载更多没变化');
  console.log(`      首屏 ${shown} 条 → ${more} 条`);
});

await step('搜索空格分词', async () => {
  await page.fill('#search', '批量 69');
  await page.waitForTimeout(500);
  const n = await countItems();
  if (n !== 1) throw new Error('命中 ' + n + ' 条');
  await page.fill('#search', '');
  await page.waitForTimeout(400);
});

await step('删除进回收站并可恢复', async () => {
  await page.fill('#search', '截图识别');
  await page.waitForTimeout(500);
  const before = await countItems();
  await page.locator('#inboxList .item').first().locator('button', { hasText: '删' }).click();
  await page.waitForTimeout(500);
  const after = await countItems();
  if (after !== before - 1) throw new Error('删除没生效');
  await page.fill('#search', '');
  await page.waitForTimeout(300);
  await page.click('.tab[data-go="more"]');
  await page.locator('#trashList button', { hasText: '恢复' }).first().click();
  await page.waitForTimeout(500);
  await goInbox();
  const has = await page.evaluate(() => window.__sl.S.items.some(i => i.text.includes('截图识别') && !i.deleted));
  if (!has) throw new Error('恢复失败');
});

await step('POST 分享目标落库', async () => {
  await page.waitForFunction(() => navigator.serviceWorker && navigator.serviceWorker.controller, null, { timeout: 15000 }).catch(() => {});
  const sent = await page.evaluate(async () => {
    const fd = new FormData();
    fd.set('text', '通过 POST 分享进来的长文本，' + '内容'.repeat(2000));
    fd.set('title', '分享标题');
    const res = await fetch('./share-target', { method: 'POST', body: fd, redirect: 'follow' });
    return res.ok;
  });
  if (!sent) throw new Error('POST 没成功');
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForTimeout(1000);
  const has = await page.evaluate(() => window.__sl.S.items.some(i => i.text.includes('通过 POST 分享')));
  if (!has) throw new Error('POST 分享没入库');
});

await step('manifest 用 POST 分享目标', async () => {
  const m = await page.evaluate(() => fetch('./manifest.webmanifest').then(r => r.json()));
  if (!m.share_target || m.share_target.method !== 'POST') throw new Error('manifest 缺 POST share_target');
  if (!m.share_target.action.includes('share-target')) throw new Error('action 不对');
  if (!m.icons || m.icons.length < 2) throw new Error('manifest 缺图标');
});

await step('库体检有数字', async () => {
  await page.click('.tab[data-go="more"]');
  await page.waitForTimeout(600);
  const t = await page.textContent('#diagBox');
  if (!/条目/.test(t) || !/占用/.test(t)) throw new Error('体检没渲染: ' + t.slice(0, 40));
});

// 截图
fs.mkdirSync(root + 'test/shots', { recursive: true });
const shot = async (name) => {
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${root}test/shots/${name}.png`, fullPage: false });
};
await goInbox(); await shot('1-inbox');
await page.click('.tab[data-go="capture"]'); await shot('2-capture');
await page.click('.tab[data-go="compose"]'); await shot('3-compose');
await page.click('.tab[data-go="more"]'); await shot('4-more');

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

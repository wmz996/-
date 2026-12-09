import { db, uid } from './db.js';
import { TEMPLATES, SOURCES, buildPrompt, withMarks, countChars, fmtNum, preview, stamp } from './compose.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const S = {
  items: [],
  settings: {
    tpl: 'merge', chunkSize: 3000, chunkMark: true, custom: '', formatVersion: 2,
    quotas: [
      { name: 'ChatGPT', used: 0, limit: 2 },
      { name: 'Claude', used: 0, limit: 2 },
      { name: 'Gemini', used: 0, limit: 2 }
    ],
    quotaDate: todayKey()
  },
  picked: [],
  out: { text: '', parts: [] },
  filter: 'all',
  q: '',
  view: 'inbox'
};

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/* ---------- 基础 ---------- */
let toastT;
function toast(msg, ms = 2000) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { el.hidden = true; }, ms);
}

async function copyText(t) {
  if (!t) return false;
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch (_) { /* 落到下面的老办法 */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = t;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;pointer-events:none';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, t.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) { return false; }
}

async function copyOrGuide(t) {
  const ok = await copyText(t);
  if (ok) { toast('已复制'); return true; }
  const box = $('#out');
  box.value = t;
  box.focus();
  box.select();
  toast('系统不放行自动复制：已帮你选中，长按选「复制」', 3200);
  return false;
}

function download(name, text, type = 'text/plain;charset=utf-8') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/* ---------- 数据 ---------- */
const live = () => S.items.filter(i => !i.deleted);

async function load() {
  const st = await db.kvGet('settings', null);
  if (st) Object.assign(S.settings, st);
  if (st && !st.formatVersion) {
    if (S.settings.tpl === 'verify') S.settings.tpl = 'merge';
    S.settings.formatVersion = 2;
  }
  if (S.settings.quotaDate !== todayKey()) {
    S.settings.quotaDate = todayKey();
    (S.settings.quotas || []).forEach(q => { q.used = 0; });
  }
  S.items = await db.allItems();
  // 回收站过期清理
  const now = Date.now();
  const dead = S.items.filter(i => i.deleted && now - (i.deletedAt || 0) > 7 * 864e5);
  for (const d of dead) await db.del(d.id);
  if (dead.length) S.items = S.items.filter(i => !dead.includes(i));
  S.items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

async function saveSettings() {
  S.settings.quotaDate = todayKey();
  await db.kvSet('settings', S.settings);
}

async function addItem({ text, source = '其他', note = '', group = '', turn = 0 }) {
  const d = new Date();
  if (!group) group = `${source}·${d.getMonth() + 1}月${d.getDate()}日`;
  if (!turn) {
    const m = note.match(/第\s*(\d+)\s*轮/);
    if (m) turn = Number(m[1]);
  }
  const it = {
    id: uid(), text, source, note, group, turn: Number(turn) || 0,
    createdAt: Date.now(), updatedAt: Date.now(), pinned: false, deleted: false
  };
  await db.put(it);
  S.items.push(it);
  return it;
}

async function updateItem(it, patch) {
  Object.assign(it, patch, { updatedAt: Date.now() });
  await db.put(it);
}

function parseShare() {
  const u = new URL(location.href);
  const text = [u.searchParams.get('text'), u.searchParams.get('title'), u.searchParams.get('url')]
    .filter(Boolean).join('\n');
  if (!text) return;
  history.replaceState(null, '', location.pathname);
  $('#capText').value = text;
  switchView('capture');
  updateCapCount();
  setTimeout(() => toast('收到分享内容，点「存入收件箱」'), 300);
}

/* ---------- 渲染：收件箱 ---------- */
function itemCard(it) {
  const el = document.createElement('div');
  el.className = 'item' + (S.picked.includes(it.id) ? ' sel' : '');
  el.dataset.id = it.id;

  const chk = document.createElement('div');
  chk.className = 'check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = S.picked.includes(it.id);
  cb.addEventListener('change', () => {
    if (cb.checked) { if (!S.picked.includes(it.id)) S.picked.push(it.id); }
    else S.picked = S.picked.filter(x => x !== it.id);
    el.classList.toggle('sel', cb.checked);
    renderBatch(); renderPicked(); renderOut();
  });
  chk.appendChild(cb);

  const body = document.createElement('div');
  const meta = document.createElement('div');
  meta.className = 'meta';
  const src = document.createElement('span');
  src.className = 'pill src'; src.textContent = it.source || '其他';
  meta.appendChild(src);
  if (it.turn) {
    const t = document.createElement('span'); t.className = 'pill turn'; t.textContent = '第' + it.turn + '轮';
    meta.appendChild(t);
  }
  if (it.note) {
    const n = document.createElement('span'); n.className = 'pill'; n.textContent = it.note;
    meta.appendChild(n);
  }
  if (it.pinned) {
    const p = document.createElement('span'); p.className = 'pill pin'; p.textContent = '置顶';
    meta.appendChild(p);
  }
  const time = document.createElement('span');
  time.className = 'time'; time.textContent = stamp(it.createdAt);
  meta.appendChild(time);

  const txt = document.createElement('div');
  txt.className = 'txt';
  txt.textContent = it.text;
  txt.addEventListener('click', () => el.classList.toggle('open'));

  const acts = document.createElement('div');
  acts.className = 'acts';
  const mk = (label, fn, cls) => {
    const b = document.createElement('button');
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', fn);
    acts.appendChild(b);
    return b;
  };
  mk('复制', async () => { if (!(await copyText(it.text))) toast('复制失败，长按正文手动选'); });
  mk('编辑', () => startEdit(el, body, it));
  mk(it.pinned ? '取消置顶' : '置顶', async () => {
    await updateItem(it, { pinned: !it.pinned });
    renderInbox();
  });
  mk('删', async () => {
    await updateItem(it, { deleted: true, deletedAt: Date.now() });
    S.picked = S.picked.filter(x => x !== it.id);
    renderAll();
    toast('已进回收站');
  }, 'del');

  body.append(meta, txt, acts);
  el.append(chk, body);
  return el;
}

function startEdit(cardEl, body, it) {
  const txt = $('.txt', body);
  const acts = $('.acts', body);
  const sourceInput = document.createElement('input');
  sourceInput.className = 'line';
  sourceInput.placeholder = '发言者 / AI 名称';
  sourceInput.value = it.source || '';
  const noteInput = document.createElement('input');
  noteInput.className = 'line';
  noteInput.placeholder = '补充说明';
  noteInput.value = it.note || '';
  const ta = document.createElement('textarea');
  ta.value = it.text;
  ta.rows = 6;
  txt.replaceWith(sourceInput, noteInput, ta);
  acts.hidden = true;
  const row = document.createElement('div');
  row.className = 'row';
  const b1 = document.createElement('button'); b1.className = 'btn primary sm'; b1.textContent = '保存';
  const b2 = document.createElement('button'); b2.className = 'btn sm'; b2.textContent = '取消';
  b1.addEventListener('click', async () => {
    await updateItem(it, {
      text: ta.value || it.text,
      source: sourceInput.value.trim() || '其他',
      note: noteInput.value.trim()
    });
    renderAll(); toast('内容和发言者已保存');
  });
  b2.addEventListener('click', renderInbox);
  row.append(b1, b2);
  body.appendChild(row);
  sourceInput.focus();
}

function renderInbox() {
  const box = $('#inboxList');
  box.textContent = '';
  const q = S.q.trim().toLowerCase();
  let arr = live();
  if (S.filter === 'pinned') arr = arr.filter(i => i.pinned);
  if (S.filter === 'today') {
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    arr = arr.filter(i => i.createdAt >= t0.getTime());
  }
  if (q) arr = arr.filter(i => (i.text + ' ' + i.source + ' ' + (i.note || '') + ' ' + (i.group || '')).toLowerCase().includes(q));
  arr = arr.slice().sort((a, b) => (b.pinned - a.pinned) || (b.createdAt - a.createdAt));

  if (!arr.length) {
    $('#inboxEmpty').hidden = false;
    renderTop(); renderBatch(); return;
  }
  $('#inboxEmpty').hidden = true;

  if (S.filter === 'group') {
    const byGroup = new Map();
    arr.forEach(i => {
      const g = i.group || '未分组';
      if (!byGroup.has(g)) byGroup.set(g, []);
      byGroup.get(g).push(i);
    });
    for (const [g, list] of byGroup) {
      const h = document.createElement('div');
      h.className = 'hint';
      h.style.cssText = 'padding:2px 4px;color:#8d8378;letter-spacing:.04em';
      h.textContent = `${g} · ${list.length} 条`;
      box.appendChild(h);
      list.forEach(i => box.appendChild(itemCard(i)));
    }
  } else {
    arr.forEach(i => box.appendChild(itemCard(i)));
  }
  renderTop(); renderBatch();
}

function renderTop() {
  const arr = live();
  const chars = arr.reduce((s, i) => s + countChars(i.text), 0);
  $('#topStat').textContent = `${arr.length} 条 · ${fmtNum(chars)} 字`;
  const t0 = new Date(); t0.setHours(0, 0, 0, 0);
  const todayN = arr.filter(i => i.createdAt >= t0.getTime()).length;
  $('#tabBadge').textContent = todayN > 0 ? String(todayN) : '';
}

function renderBatch() {
  const bar = $('#batchbar');
  const n = S.picked.length;
  bar.hidden = n === 0;
  document.body.classList.toggle('has-batch', n > 0);
  if (!n) return;
  const chars = S.picked.map(id => S.items.find(i => i.id === id)).filter(Boolean)
    .reduce((s, i) => s + countChars(i.text), 0);
  $('#batchInfo').textContent = `已选 ${n} 条 · ${fmtNum(chars)} 字`;
}

/* ---------- 渲染：合成 ---------- */
function renderPicked() {
  const box = $('#pickedList');
  box.textContent = '';
  const arr = S.picked.map(id => S.items.find(i => i.id === id)).filter(Boolean);
  $('#pickedCount').textContent = arr.length;
  const chars = arr.reduce((s, i) => s + countChars(i.text), 0);
  $('#pickedMeta').textContent = `${fmtNum(chars)} 字 · 约 ${Math.max(1, Math.ceil(chars / 1.6 / 100) * 100)} tokens`;
  $('#pickedEmpty').hidden = arr.length > 0;

  arr.forEach((it, idx) => {
    const li = document.createElement('li');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = idx + 1;
    const t = document.createElement('span'); t.className = 't';
    t.textContent = `${it.source}｜${preview(it.text, 40)}`;
    const mv = document.createElement('div'); mv.className = 'mv';
    const up = document.createElement('button'); up.textContent = '↑';
    up.addEventListener('click', () => { if (idx > 0) { [S.picked[idx - 1], S.picked[idx]] = [S.picked[idx], S.picked[idx - 1]]; renderPicked(); renderOut(); } });
    const dn = document.createElement('button'); dn.textContent = '↓';
    dn.addEventListener('click', () => { if (idx < S.picked.length - 1) { [S.picked[idx + 1], S.picked[idx]] = [S.picked[idx], S.picked[idx + 1]]; renderPicked(); renderOut(); } });
    const rm = document.createElement('button'); rm.textContent = '✕';
    rm.addEventListener('click', () => { S.picked = S.picked.filter(x => x !== it.id); renderPicked(); renderOut(); renderInbox(); });
    mv.append(up, dn, rm);
    li.append(n, t, mv);
    box.appendChild(li);
  });
}

function currentTpl() {
  return TEMPLATES.find(t => t.id === S.settings.tpl) || TEMPLATES[0];
}

function renderOut() {
  const items = S.picked.map(id => S.items.find(i => i.id === id)).filter(Boolean);
  const { text, parts } = buildPrompt(items, {
    tpl: S.settings.tpl,
    extra: $('#extra').value,
    chunkSize: S.settings.chunkSize,
    custom: S.settings.custom
  });
  const marked = S.settings.chunkMark ? withMarks(parts) : parts;
  S.out = { text: items.length ? marked.join('\n\n') : '', parts: marked };

  $('#out').value = S.out.text;
  $('#outStat').textContent = `${fmtNum(countChars(S.out.text))} 字 · ${parts.length} 段`;

  const card = $('#partsCard');
  card.hidden = parts.length < 2 || !items.length;
  $('#partsTag').textContent = `${parts.length} 段`;
  const btns = $('#partsBtns');
  btns.textContent = '';
  if (!card.hidden) {
    marked.forEach((p, i) => {
      const b = document.createElement('button');
      b.className = 'btn' + (i === 0 ? ' primary' : '');
      b.textContent = `第 ${i + 1} 段`;
      b.addEventListener('click', async () => {
        if (await copyOrGuide(p)) {
          b.classList.remove('primary');
          const next = btns.children[i + 1];
          if (next) next.classList.add('primary');
        }
      });
      btns.appendChild(b);
    });
  }

  const chars = countChars(S.out.text);
  $('#outHint').textContent = !items.length
    ? ''
    : parts.length > 1
      ? `超过 ${fmtNum(S.settings.chunkSize)} 字，已切段。目标 AI 能吃长文就整段复制，输入框卡或会被截断再走分段。`
      : chars > 8000
        ? `${fmtNum(chars)} 字偏长，有些 App 会静默截断。发完核对一下最后一句还在不在。`
        : '可以整段复制，也能直接推给别的 App。';
}

/* ---------- 渲染：更多 ---------- */
function renderQuotas() {
  const box = $('#quotas');
  box.textContent = '';
  $('#quotaDate').textContent = todayKey().replace(/-/g, '.');
  (S.settings.quotas || []).forEach((q, i) => {
    const row = document.createElement('div');
    row.className = 'quota' + (q.used >= q.limit ? ' out' : '');
    const name = document.createElement('span'); name.className = 'name'; name.textContent = q.name;
    const minus = document.createElement('button'); minus.textContent = '−'; minus.setAttribute('aria-label', '减一次');
    minus.addEventListener('click', () => { q.used = Math.max(0, q.used - 1); saveSettings(); renderQuotas(); });
    const num = document.createElement('span'); num.className = 'num';
    num.innerHTML = `已用 <b>${q.used}</b> / ${q.limit}`;
    const plus = document.createElement('button'); plus.textContent = '+'; plus.setAttribute('aria-label', '记一次');
    plus.addEventListener('click', () => { q.used = Math.min(99, q.used + 1); saveSettings(); renderQuotas(); });
    row.append(name, minus, num, plus);
    box.appendChild(row);
  });
  const outs = (S.settings.quotas || []).filter(q => q.used >= q.limit);
  $('#quotaHint').textContent = outs.length
    ? `${outs.map(q => q.name).join('、')} 今天文件额度用完了。改用文本模式：把内容当正文发，不占附件次数。`
    : '点「+」记一次上传。';
}

function renderTrash() {
  const box = $('#trashList');
  box.textContent = '';
  const arr = S.items.filter(i => i.deleted).sort((a, b) => b.deletedAt - a.deletedAt);
  $('#trashTag').textContent = arr.length + ' 条';
  $('#trashEmpty').hidden = arr.length > 0;
  arr.forEach(it => {
    const el = document.createElement('div');
    el.className = 'item';
    el.style.gridTemplateColumns = '1fr';
    const body = document.createElement('div');
    const meta = document.createElement('div'); meta.className = 'meta';
    const src = document.createElement('span'); src.className = 'pill src'; src.textContent = it.source;
    const time = document.createElement('span'); time.className = 'time'; time.textContent = stamp(it.createdAt);
    meta.append(src, time);
    const txt = document.createElement('div'); txt.className = 'txt'; txt.textContent = it.text;
    const acts = document.createElement('div'); acts.className = 'acts';
    const b1 = document.createElement('button'); b1.textContent = '恢复';
    b1.addEventListener('click', async () => { await updateItem(it, { deleted: false, deletedAt: 0 }); renderAll(); });
    const b2 = document.createElement('button'); b2.className = 'del'; b2.textContent = '彻底删';
    b2.addEventListener('click', async () => {
      await db.del(it.id);
      S.items = S.items.filter(x => x.id !== it.id);
      renderAll();
    });
    acts.append(b1, b2);
    body.append(meta, txt, acts);
    el.appendChild(body);
    box.appendChild(el);
  });
}

function renderAll() {
  renderInbox(); renderPicked(); renderOut(); renderQuotas(); renderTrash();
}

/* ---------- 视图 ---------- */
function switchView(v) {
  S.view = v;
  $$('.view').forEach(s => { s.hidden = s.dataset.view !== v; });
  $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.go === v));
  window.scrollTo({ top: 0 });
}

/* ---------- 事件 ---------- */
function bind() {
  $$('.tab').forEach(b => b.addEventListener('click', () => switchView(b.dataset.go)));
  $('#batchGo').addEventListener('click', () => { switchView('compose'); renderPicked(); renderOut(); });

  $('#search').addEventListener('input', e => { S.q = e.target.value; renderInbox(); });
  $('#filterChips').addEventListener('click', e => {
    const b = e.target.closest('.chip');
    if (!b) return;
    $$('#filterChips .chip').forEach(x => x.classList.toggle('on', x === b));
    S.filter = b.dataset.filter;
    renderInbox();
  });

  // 抓取
  const cap = $('#capText');
  const saved = localStorage.getItem('shoulong.draft');
  if (saved) cap.value = saved;
  cap.addEventListener('input', () => {
    localStorage.setItem('shoulong.draft', cap.value);
    updateCapCount();
  });
  const srcBox = $('#capSources');
  SOURCES.forEach((s, i) => {
    const b = document.createElement('button');
    b.className = 'chip' + (i === 0 ? ' on' : '');
    b.textContent = s;
    b.addEventListener('click', () => {
      $$('#capSources .chip').forEach(x => x.classList.toggle('on', x === b));
    });
    srcBox.appendChild(b);
  });

  $('#capClip').addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t) { toast('剪贴板是空的'); return; }
      cap.value = t;
      localStorage.setItem('shoulong.draft', t);
      updateCapCount();
      toast('已读入剪贴板');
    } catch (_) {
      cap.focus();
      toast('这个页面不给读剪贴板，长按输入框手动粘贴', 3000);
    }
  });

  $('#capSave').addEventListener('click', async () => {
    const text = cap.value;
    if (!text.trim()) { toast('先放点内容进来'); return; }
    const srcBtn = $('#capSources .chip.on');
    const speaker = $('#capSpeaker').value.trim();
    const it = await addItem({
      text,
      source: speaker || (srcBtn ? srcBtn.textContent : '其他'),
      note: $('#capNote').value.trim()
    });
    cap.value = '';
    localStorage.removeItem('shoulong.draft');
    $('#capNote').value = '';
    $('#capSpeaker').value = '';
    updateCapCount();
    renderAll();
    toast('已存入收件箱');
    if (S.picked.length) S.picked.push(it.id);
  });

  // OCR
  $('#ocrFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    const stat = $('#ocrStat');
    stat.textContent = '准备识别引擎…';
    try {
      const { ocrImage } = await import('./ocr.js');
      const text = await ocrImage(f, (status, pct) => {
        stat.textContent = pct != null ? `${status} ${pct}%` : status;
      });
      $('#ocrOut').value = text;
      stat.textContent = text ? `认出 ${countChars(text)} 字，可改完再存` : '没认出字，换张清楚点的图';
    } catch (err) {
      stat.textContent = '识别引擎没加载出来（需要联网一次）。可以先用系统截图认字。';
    }
    e.target.value = '';
  });
  $('#ocrOut').addEventListener('input', () => {
    $('#ocrStat').textContent = `已改，${countChars($('#ocrOut').value)} 字`;
  });

  // 合成
  const sel = $('#tpl');
  TEMPLATES.forEach(t => {
    const o = document.createElement('option');
    o.value = t.id; o.textContent = t.name;
    sel.appendChild(o);
  });
  sel.value = S.settings.tpl;
  $('#tplDesc').textContent = currentTpl().desc;
  sel.addEventListener('change', () => {
    S.settings.tpl = sel.value;
    saveSettings();
    $('#tplDesc').textContent = currentTpl().desc;
    renderOut();
  });

  let tExtra;
  $('#extra').addEventListener('input', () => {
    clearTimeout(tExtra);
    tExtra = setTimeout(renderOut, 180);
  });
  $('#chunkSize').value = S.settings.chunkSize;
  $('#chunkSize').addEventListener('input', e => {
    S.settings.chunkSize = Math.max(300, Number(e.target.value) || 3000);
    saveSettings(); renderOut();
  });
  $('#chunkMark').checked = S.settings.chunkMark;
  $('#chunkMark').addEventListener('change', e => {
    S.settings.chunkMark = e.target.checked; saveSettings(); renderOut();
  });

  $('#clearPicked').addEventListener('click', () => { S.picked = []; renderPicked(); renderOut(); renderInbox(); });
  $('#pickRecent').addEventListener('click', () => {
    const arr = live().slice().sort((a, b) => b.createdAt - a.createdAt).slice(0, 3).reverse();
    S.picked = arr.map(i => i.id);
    renderPicked(); renderOut(); renderInbox();
  });
  $('#pickAll').addEventListener('click', () => {
    const t0 = new Date(); t0.setHours(0, 0, 0, 0);
    S.picked = live().filter(i => i.createdAt >= t0.getTime()).map(i => i.id);
    renderPicked(); renderOut(); renderInbox();
  });

  $('#copyOut').addEventListener('click', () => copyOrGuide(S.out.text));
  $('#shareOut').addEventListener('click', async () => {
    if (!S.out.text) { toast('还没内容'); return; }
    if (navigator.share) {
      try { await navigator.share({ title: '收拢', text: S.out.text }); }
      catch (_) { /* 用户取消 */ }
    } else {
      copyOrGuide(S.out.text);
    }
  });
  $('#dlOut').addEventListener('click', () => {
    if (!S.out.text) { toast('还没内容'); return; }
    download(`收拢-${stamp(Date.now()).replace(/[: ]/g, '-')}.md`, S.out.text, 'text/markdown;charset=utf-8');
    toast('已下载');
  });

  // 页面内悬浮快速录入（仅本页面可见，不是系统级跨 App 悬浮窗）
  const quickPanel = $('#quickPanel');
  const fab = $('#quickFab');
  let suppressFabClick = false;
  fab.addEventListener('click', () => {
    if (suppressFabClick) { suppressFabClick = false; return; }
    quickPanel.hidden = !quickPanel.hidden;
    if (!quickPanel.hidden) $('#quickSpeaker').focus();
  });
  // 可拖动调整页面内悬浮按钮位置
  let drag = null;
  fab.addEventListener('pointerdown', e => {
    drag = { x: e.clientX, y: e.clientY, left: fab.getBoundingClientRect().left,
      top: fab.getBoundingClientRect().top, moved: false };
    fab.setPointerCapture(e.pointerId);
  });
  fab.addEventListener('pointermove', e => {
    if (!drag) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
    if (!drag.moved) return;
    fab.style.left = Math.max(4, Math.min(innerWidth - 58, drag.left + dx)) + 'px';
    fab.style.top = Math.max(4, Math.min(innerHeight - 62, drag.top + dy)) + 'px';
    fab.style.right = 'auto'; fab.style.bottom = 'auto';
  });
  fab.addEventListener('pointerup', () => { if (drag && drag.moved) suppressFabClick = true; drag = null; });
  fab.addEventListener('pointercancel', () => { drag = null; });
  $('#quickClose').addEventListener('click', () => { quickPanel.hidden = true; });
  $('#quickSave').addEventListener('click', async () => {
    const text = $('#quickText').value;
    if (!text.trim()) { toast('先放入一段内容'); $('#quickText').focus(); return; }
    const speaker = $('#quickSpeaker').value.trim() || '其他';
    await addItem({ text, source: speaker, note: $('#quickNote').value.trim() });
    $('#quickText').value = '';
    $('#quickNote').value = '';
    renderAll();
    quickPanel.hidden = true;
    toast('已收拢：' + speaker);
  });
  $('#quickGoInbox').addEventListener('click', () => {
    quickPanel.hidden = true;
    switchView('inbox');
  });

  // 更多
  $('#expJson').addEventListener('click', () => {
    const data = { version: 1, exportedAt: Date.now(), items: S.items, settings: S.settings };
    download(`收拢备份-${todayKey()}.json`, JSON.stringify(data, null, 2), 'application/json');
    toast('已导出');
  });
  $('#impJson').addEventListener('click', () => $('#impFile').click());
  $('#impFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const incoming = Array.isArray(data.items) ? data.items : [];
      const map = new Map(S.items.map(i => [i.id, i]));
      let added = 0, updated = 0;
      for (const it of incoming) {
        if (!it.id) it.id = uid();
        const old = map.get(it.id);
        if (!old) { S.items.push(it); added++; }
        else if ((it.updatedAt || 0) > (old.updatedAt || 0)) { Object.assign(old, it); updated++; }
      }
      S.items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
      await db.putMany(S.items);
      if (data.settings) { Object.assign(S.settings, data.settings); await saveSettings(); }
      renderAll();
      toast(`导入完成：新增 ${added}，更新 ${updated}`);
    } catch (_) {
      toast('这个文件读不出来');
    }
  });

  let installEvt = null;
  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault(); installEvt = e; $('#installBtn').hidden = false;
  });
  $('#installBtn').addEventListener('click', async () => {
    if (!installEvt) return;
    installEvt.prompt();
    installEvt = null;
    $('#installBtn').hidden = true;
  });

  $('#demoBtn').addEventListener('click', async () => {
    const demo = [
      {
        text: '结论：可以在不触发附件上传的前提下，把多份回答合并成一条纯文本提示词。具体做法是把每份回答用分隔符包起来，再在最前面写核验指令。这样既不占每日文件额度，也不会让输入框一次性吞下几十 KB。',
        source: 'ChatGPT', note: '示例'
      },
      {
        text: '要注意的是，一次粘贴超过约 3000 字时，部分输入法会把整段当成一个组字缓冲区，删除时光标移动就会卡。建议按段落分段粘贴，每段之间等输入法提交一次。',
        source: 'Claude', note: '示例'
      },
      {
        text: '第三方 OCR 在私密频道截图上的识别率取决于字号和对比度。中文横排、字号大于 14px 时通常在 90% 以上；竖排或带背景图的会明显下降。',
        source: 'Grok', note: '示例'
      }
    ];
    for (const d of demo) await addItem(d);
    renderAll();
    toast('塞了 3 条示例');
  });
}

function updateCapCount() {
  $('#capCount').textContent = `${fmtNum(countChars($('#capText').value))} 字`;
}

/* ---------- 启动 ---------- */
async function boot() {
  await load();
  bind();
  renderAll();
  updateCapCount();
  parseShare();
  switchView(S.view);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

boot();

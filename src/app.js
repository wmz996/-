import { db, uid } from './db.js';
import {
  TEMPLATES, SOURCES, buildPrompt, withMarks, countChars, fmtNum, preview, stamp,
  hashText, splitItemText, estimateTokens, parseTags
} from './compose.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

const DEFAULTS = {
  tpl: 'merge', chunkSize: 3000, chunkMark: true, custom: '', sort: 'new',
  autoShare: true, autoInbox: false, formatVersion: 3,
  quotas: [
    { name: 'ChatGPT', used: 0, limit: 2 },
    { name: 'Claude', used: 0, limit: 2 },
    { name: 'Gemini', used: 0, limit: 2 }
  ],
  quotaDate: todayKey()
};

const S = {
  items: [],
  counts: new Map(),   // id -> 非空白字数，避免每次渲染把所有正文重算一遍
  dups: new Map(),     // 指纹 -> 条数
  totalChars: 0,
  settings: { ...DEFAULTS, quotas: DEFAULTS.quotas.map(q => ({ ...q })) },
  picked: [],
  out: { text: '', parts: [] },
  filter: 'all',
  tag: '',
  q: '',
  limit: 60,
  view: 'inbox'
};

const PAGE = 60;

function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
function startOfToday() {
  const t = new Date(); t.setHours(0, 0, 0, 0); return t.getTime();
}

// 同一毫秒建的多条也要有确定先后，否则列表顺序会跳
let seqCounter = 0;
const nextSeq = () => ++seqCounter;

/* ---------- 基础 ---------- */
let toastT;
function toast(msg, opt = {}) {
  const el = $('#toast');
  el.textContent = '';
  const span = document.createElement('span');
  span.textContent = msg;
  el.appendChild(span);
  if (opt.action) {
    const b = document.createElement('button');
    b.className = 'toast-act';
    b.type = 'button';
    b.textContent = opt.action.label;
    b.addEventListener('click', () => { el.hidden = true; opt.action.fn(); });
    el.appendChild(b);
  }
  el.hidden = false;
  clearTimeout(toastT);
  toastT = setTimeout(() => { el.hidden = true; }, opt.ms || 2400);
}

// 复制不设上限：传进来多少复制多少，任何地方都不截断。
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
  if (ok) { toast(`已复制 ${fmtNum(countChars(t))} 字`); return true; }
  const box = $('#out');
  if (box) {
    box.value = t;
    box.focus();
    box.select();
  }
  toast('系统不放行自动复制：已帮你选中，长按选「复制」', { ms: 3200 });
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

// 统一弹层：body 纯文本，actions 返回值
function ask({ title, body, actions, input }) {
  return new Promise(resolve => {
    const d = document.createElement('dialog');
    d.className = 'sheet';
    const h = document.createElement('h3');
    h.textContent = title;
    d.appendChild(h);
    if (body) {
      const p = document.createElement('p');
      p.className = 'sheet-body';
      p.textContent = body;
      d.appendChild(p);
    }
    let field = null;
    if (input) {
      field = document.createElement('input');
      field.className = 'line';
      field.placeholder = input.placeholder || '';
      field.value = input.value || '';
      d.appendChild(field);
    }
    const row = document.createElement('div');
    row.className = 'sheet-acts';
    (actions || [{ label: '知道了', value: 'ok', kind: 'primary' }]).forEach(a => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn' + (a.kind === 'primary' ? ' primary' : a.kind === 'danger' ? ' danger' : '');
      b.textContent = a.label;
      b.addEventListener('click', () => d.close(a.value));
      row.appendChild(b);
    });
    d.appendChild(row);
    d.addEventListener('close', () => {
      const v = d.returnValue || 'cancel';
      const val = field ? field.value : null;
      d.remove();
      resolve({ value: v, input: val });
    });
    document.body.appendChild(d);
    d.showModal();
    if (field) setTimeout(() => field.focus(), 60);
  });
}

/* ---------- 数据 ---------- */
const live = () => S.items.filter(i => !i.deleted);
const byId = id => S.items.find(i => i.id === id);

function recount() {
  S.counts.clear();
  S.dups.clear();
  let total = 0;
  for (const it of S.items) {
    const n = countChars(it.text);
    S.counts.set(it.id, n);
    if (!it.deleted) {
      total += n;
      const h = it.h || hashText(it.text);
      S.dups.set(h, (S.dups.get(h) || 0) + 1);
    }
  }
  S.totalChars = total;
}

const count = it => S.counts.has(it.id) ? S.counts.get(it.id) : countChars(it.text);

async function load() {
  const st = await db.kvGet('settings', null);
  if (st) {
    S.settings = { ...DEFAULTS, ...st, quotas: st.quotas || DEFAULTS.quotas.map(q => ({ ...q })) };
  }
  if (!S.settings.formatVersion || S.settings.formatVersion < 3) {
    if (S.settings.tpl === 'verify') S.settings.tpl = 'merge';
    S.settings.formatVersion = 3;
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
  S.items.forEach(it => {
    if (!Array.isArray(it.tags)) it.tags = [];
    if (!it.h) it.h = hashText(it.text);
    it.turn = Number(it.turn) || 0;
  });
  fixSeq();
  recount();
}

// 老数据没有 seq，按创建时间补一个，保证先后稳定
function fixSeq() {
  S.items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  let max = 0;
  S.items.forEach(it => { if (Number.isFinite(it.seq) && it.seq > max) max = it.seq; });
  seqCounter = Math.max(seqCounter, max);
  S.items.forEach((it, i) => {
    if (!Number.isFinite(it.seq) || it.seq <= 0) it.seq = ++seqCounter;
  });
}

let settingsT;
function saveSettings() {
  S.settings.quotaDate = todayKey();
  clearTimeout(settingsT);
  settingsT = setTimeout(() => {
    db.kvSet('settings', S.settings).catch(() => toast('设置没存上，可能空间不够'));
  }, 120);
}

async function createItem({ text, source = '其他', note = '', tags = [], group = '', turn = 0 }) {
  const d = new Date();
  const tagList = Array.isArray(tags) ? tags.filter(Boolean) : parseTags(tags);
  if (!group) group = `${source}·${d.getMonth() + 1}月${d.getDate()}日`;
  if (!turn) {
    const m = String(note || '').match(/第\s*(\d+)\s*轮/);
    if (m) turn = Number(m[1]);
  }
  const it = {
    id: uid(), text, source, note, tags: tagList, group,
    turn: Number(turn) || 0, seq: nextSeq(), createdAt: Date.now(), updatedAt: Date.now(),
    pinned: false, deleted: false, h: hashText(text)
  };
  try {
    await db.put(it);
  } catch (e) {
    throw new Error('storage');
  }
  S.items.push(it);
  recount();
  return it;
}

async function updateItem(it, patch) {
  const wasLive = !it.deleted;
  const before = count(it);
  Object.assign(it, patch, { updatedAt: Date.now() });
  if ('text' in patch) it.h = hashText(it.text);
  try {
    await db.put(it);
  } catch (e) {
    toast('保存失败：本地空间可能不够');
    throw e;
  }
  const after = countChars(it.text);
  S.counts.set(it.id, after);
  if (wasLive && !it.deleted) S.totalChars += after - before;
  else if (wasLive && it.deleted) S.totalChars -= before;
  else if (!wasLive && !it.deleted) S.totalChars += after;
  // 重复只跟指纹有关，不必把所有正文再数一遍
  S.dups.clear();
  live().forEach(x => { const h = x.h || hashText(x.text); S.dups.set(h, (S.dups.get(h) || 0) + 1); });
}

async function softDelete(it) {
  await updateItem(it, { deleted: true, deletedAt: Date.now() });
  S.picked = S.picked.filter(x => x !== it.id);
}

function findDuplicate(text) {
  const h = hashText(text);
  return live().find(i => (i.h || hashText(i.text)) === h) || null;
}

/* ---------- 搜索 ---------- */
const terms = () => S.q.trim().toLowerCase().split(/\s+/).filter(Boolean);

function haystack(it) {
  return `${it.text}\n${it.source || ''}\n${it.note || ''}\n${(it.tags || []).join(' ')}\n${it.group || ''}`.toLowerCase();
}

function visibleItems() {
  let arr = live().slice();
  if (S.filter === 'pinned') arr = arr.filter(i => i.pinned);
  if (S.filter === 'today') { const t0 = startOfToday(); arr = arr.filter(i => (i.createdAt || 0) >= t0); }
  if (S.filter === 'dup') arr = arr.filter(i => (S.dups.get(i.h || hashText(i.text)) || 0) > 1);
  if (S.tag) arr = arr.filter(i => (i.tags || []).includes(S.tag));
  const ts = terms();
  if (ts.length) arr = arr.filter(i => { const h = haystack(i); return ts.every(t => h.includes(t)); });

  const sort = S.settings.sort || 'new';
  const order = (a, b) => (a.seq || 0) - (b.seq || 0) || (a.createdAt || 0) - (b.createdAt || 0);
  if (sort === 'old') arr.sort(order);
  else if (sort === 'long') arr.sort((a, b) => count(b) - count(a) || order(b, a));
  else if (sort === 'short') arr.sort((a, b) => count(a) - count(b) || order(b, a));
  else if (sort === 'source') arr.sort((a, b) => String(a.source).localeCompare(String(b.source), 'zh') || order(b, a));
  else arr.sort((a, b) => order(b, a));

  // 置顶只在时间序里优先，长度排序时保持原样
  if (sort === 'new' || sort === 'old') arr.sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
  return arr;
}

/* ---------- 渲染：收件箱 ---------- */
function highlightInto(el, text, ts, max = 800) {
  if (!ts.length || !text) { el.textContent = text; return; }
  const lower = text.toLowerCase();
  let first = -1;
  for (const t of ts) {
    const i = lower.indexOf(t);
    if (i >= 0 && (first < 0 || i < first)) first = i;
  }
  let start = 0;
  if (first > 180) start = Math.max(0, first - 70);
  let s = text.slice(start, start + max);
  const cutTail = start + max < text.length;
  if (start > 0) s = '…' + s;
  if (cutTail) s += '…';

  const safe = ts.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean)
    .sort((a, b) => b.length - a.length);
  if (!safe.length) { el.textContent = s; return; }
  const re = new RegExp(safe.join('|'), 'gi');
  const frag = document.createDocumentFragment();
  let last = 0, m;
  while ((m = re.exec(s))) {
    if (m.index > last) frag.appendChild(document.createTextNode(s.slice(last, m.index)));
    const mk = document.createElement('mark');
    mk.textContent = m[0];
    frag.appendChild(mk);
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
    if (m.index > 3000) break;
  }
  if (last < s.length) frag.appendChild(document.createTextNode(s.slice(last)));
  el.textContent = '';
  el.appendChild(frag);
}

function itemCard(it) {
  const el = document.createElement('div');
  el.className = 'item' + (S.picked.includes(it.id) ? ' sel' : '');
  el.dataset.id = it.id;

  const chk = document.createElement('div');
  chk.className = 'check';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = S.picked.includes(it.id);
  cb.setAttribute('aria-label', '选择这条');
  cb.addEventListener('change', () => {
    if (cb.checked) { if (!S.picked.includes(it.id)) S.picked.push(it.id); }
    else S.picked = S.picked.filter(x => x !== it.id);
    el.classList.toggle('sel', cb.checked);
    renderBatch(); renderPicked(); renderOut();
  });
  chk.appendChild(cb);

  const body = document.createElement('div');
  body.className = 'body';

  const meta = document.createElement('div');
  meta.className = 'meta';
  const src = document.createElement('span');
  src.className = 'pill src'; src.textContent = it.source || '其他';
  meta.appendChild(src);
  if (it.turn) {
    const t = document.createElement('span'); t.className = 'pill turn'; t.textContent = '第' + it.turn + '轮';
    meta.appendChild(t);
  }
  (it.tags || []).forEach(tag => {
    const t = document.createElement('button');
    t.type = 'button';
    t.className = 'pill tagpill';
    t.textContent = '#' + tag;
    t.addEventListener('click', e => { e.stopPropagation(); setTag(S.tag === tag ? '' : tag); });
    meta.appendChild(t);
  });
  if ((S.dups.get(it.h || hashText(it.text)) || 0) > 1) {
    const d = document.createElement('span'); d.className = 'pill dup'; d.textContent = '有重复';
    meta.appendChild(d);
  }
  if (it.pinned) {
    const p = document.createElement('span'); p.className = 'pill pin'; p.textContent = '置顶';
    meta.appendChild(p);
  }
  if (it.note) {
    const n = document.createElement('span'); n.className = 'pill'; n.textContent = it.note;
    meta.appendChild(n);
  }
  const time = document.createElement('span');
  time.className = 'time'; time.textContent = stamp(it.createdAt);
  meta.appendChild(time);

  const txt = document.createElement('div');
  txt.className = 'txt';
  highlightInto(txt, it.text, terms());
  txt.addEventListener('click', () => el.classList.toggle('open'));

  const acts = document.createElement('div');
  acts.className = 'acts';
  const mk = (label, fn, cls) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (cls) b.className = cls;
    b.addEventListener('click', fn);
    acts.appendChild(b);
    return b;
  };
  mk('复制', async () => { if (!(await copyText(it.text))) toast('复制失败，长按正文手动选'); else toast(`已复制 ${fmtNum(count(it))} 字`); });
  mk('编辑', () => startEdit(el, body, it));
  mk(it.pinned ? '取消置顶' : '置顶', async () => {
    await updateItem(it, { pinned: !it.pinned });
    renderInbox(); renderTop();
  });
  mk('拆分', () => splitOne(it));
  mk('删', async () => {
    await softDelete(it);
    renderAll();
    toast('已进回收站', { action: { label: '撤销', fn: async () => { await updateItem(it, { deleted: false, deletedAt: 0 }); renderAll(); } } });
  }, 'del');

  body.append(meta, txt, acts);
  el.append(chk, body);
  return el;
}

function startEdit(cardEl, body, it) {
  if ($('.editor', body)) return;
  const txt = $('.txt', body);
  const acts = $('.acts', body);

  const wrap = document.createElement('div');
  wrap.className = 'editor';
  const row1 = document.createElement('div');
  row1.className = 'row tight';
  const sourceInput = document.createElement('input');
  sourceInput.className = 'line grow1';
  sourceInput.placeholder = '发言者 / AI 名称';
  sourceInput.value = it.source || '';
  const turnInput = document.createElement('input');
  turnInput.className = 'line turnin';
  turnInput.type = 'number';
  turnInput.min = '0';
  turnInput.placeholder = '轮次';
  turnInput.value = it.turn || '';
  row1.append(sourceInput, turnInput);

  const groupInput = document.createElement('input');
  groupInput.className = 'line';
  groupInput.placeholder = '会话（同一次对话归在一起）';
  groupInput.value = it.group || '';

  const noteInput = document.createElement('input');
  noteInput.className = 'line';
  noteInput.placeholder = '补充说明';
  noteInput.value = it.note || '';

  const tagsInput = document.createElement('input');
  tagsInput.className = 'line';
  tagsInput.placeholder = '标签（空格或逗号分隔）';
  tagsInput.value = (it.tags || []).join(' ');

  const ta = document.createElement('textarea');
  ta.rows = 8;
  ta.value = it.text;

  const row = document.createElement('div');
  row.className = 'row tight';
  const b1 = document.createElement('button');
  b1.type = 'button'; b1.className = 'btn primary sm'; b1.textContent = '保存';
  const b2 = document.createElement('button');
  b2.type = 'button'; b2.className = 'btn sm'; b2.textContent = '取消';
  row.append(b1, b2);

  wrap.append(row1, groupInput, noteInput, tagsInput, ta, row);
  txt.replaceWith(wrap);
  acts.hidden = true;

  const quit = () => { renderInbox(); renderPicked(); renderOut(); };
  b2.addEventListener('click', quit);
  b1.addEventListener('click', async () => {
    if (!ta.value.trim()) { toast('正文不能为空'); return; }
    const tags = parseTags(tagsInput.value);
    await updateItem(it, {
      text: ta.value,
      source: sourceInput.value.trim() || '其他',
      note: noteInput.value.trim(),
      group: groupInput.value.trim() || it.group,
      tags,
      turn: Math.max(0, Number(turnInput.value) || 0)
    });
    renderAll(); renderTop();
    toast('已保存');
  });
  sourceInput.focus();
}

async function splitOne(it) {
  const parts = splitItemText(it.text);
  if (parts.length < 2) {
    toast('没找到可拆的分隔（空行、===、---、第 N 轮）');
    return;
  }
  const res = await ask({
    title: `拆成 ${parts.length} 条？`,
    body: parts.slice(0, 4).map((p, i) => `${i + 1}. ${preview(p, 40)}`).join('\n') + (parts.length > 4 ? '\n…' : ''),
    actions: [
      { label: `拆成 ${parts.length} 条`, value: 'go', kind: 'primary' },
      { label: '取消', value: 'cancel' }
    ]
  });
  if (res.value !== 'go') return;
  await updateItem(it, { text: parts[0] });
  for (let i = 1; i < parts.length; i++) {
    await createItem({
      text: parts[i], source: it.source, note: it.note, tags: it.tags,
      group: it.group, turn: it.turn ? it.turn + i : 0
    });
  }
  renderAll();
  toast(`已拆成 ${parts.length} 条`);
}

function renderInbox() {
  const box = $('#inboxList');
  box.textContent = '';
  const arr = visibleItems();
  const ts = terms();

  if (!arr.length) {
    const hasAny = live().length > 0;
    const empty = $('#inboxEmpty');
    empty.hidden = false;
    empty.textContent = hasAny ? '这个筛选下没有内容。换个条件或清空搜索。' : '';
    if (!hasAny) empty.innerHTML = '还没有内容。<br>去「抓取」放一段进来，或在别的 App 里长按文字 → 分享 → 收拢。';
    $('#loadMore').hidden = true;
    renderTop(); renderBatch(); return;
  }
  $('#inboxEmpty').hidden = true;

  let shown = arr.slice(0, S.limit);
  // 按会话看时，别把同一组切到两页
  if (S.filter === 'group' && shown.length) {
    const g = shown[shown.length - 1].group;
    let i = shown.length;
    while (i < arr.length && arr[i].group === g) { shown.push(arr[i]); i++; }
  }

  if (S.filter === 'group') {
    let cur = null;
    for (const it of shown) {
      if (it.group !== cur) {
        cur = it.group;
        const h = document.createElement('div');
        h.className = 'grouph';
        const n = shown.filter(x => x.group === cur).length;
        h.textContent = `${cur || '未分组'} · ${n} 条`;
        box.appendChild(h);
      }
      box.appendChild(itemCard(it));
    }
  } else {
    shown.forEach(i => box.appendChild(itemCard(i)));
  }

  const more = $('#loadMore');
  const left = arr.length - shown.length;
  more.hidden = left <= 0;
  if (left > 0) more.textContent = `显示更多（还有 ${left} 条）`;
  renderTop(); renderBatch();
}

function renderTagChips() {
  const box = $('#tagChips');
  box.textContent = '';
  const counts = new Map();
  live().forEach(i => (i.tags || []).forEach(t => counts.set(t, (counts.get(t) || 0) + 1)));
  if (!counts.size) { box.hidden = true; return; }
  box.hidden = false;
  const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'));
  sorted.slice(0, 14).forEach(([t, n]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip' + (S.tag === t ? ' on' : '');
    b.textContent = `#${t} ${n}`;
    b.addEventListener('click', () => setTag(S.tag === t ? '' : t));
    box.appendChild(b);
  });
  if (S.tag && !counts.has(S.tag)) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'chip on'; b.textContent = `#${S.tag}`;
    b.addEventListener('click', () => setTag(''));
    box.appendChild(b);
  }
}

function setTag(t) {
  S.tag = t;
  S.limit = PAGE;
  renderTagChips(); renderInbox();
}

function renderTop() {
  const arr = live();
  $('#topStat').textContent = `${arr.length} 条 · ${fmtNum(S.totalChars)} 字`;
  const t0 = startOfToday();
  const todayN = arr.filter(i => (i.createdAt || 0) >= t0).length;
  $('#tabBadge').textContent = todayN > 0 ? String(todayN) : '';
}

function renderBatch() {
  const bar = $('#batchbar');
  const n = S.picked.length;
  // 批量条只在收件箱出现，别挡住别页的按钮和正文
  const show = n > 0 && S.view === 'inbox';
  bar.hidden = !show;
  document.body.classList.toggle('has-batch', show);
  if (!n) return;
  const chars = S.picked.map(byId).filter(Boolean).reduce((s, i) => s + count(i), 0);
  $('#batchInfo').textContent = `已选 ${n} 条 · ${fmtNum(chars)} 字`;
}

/* ---------- 渲染：合成 ---------- */
function pickedItems() {
  return S.picked.map(byId).filter(Boolean);
}

function renderPicked() {
  const box = $('#pickedList');
  box.textContent = '';
  const arr = pickedItems();
  $('#pickedCount').textContent = S.picked.length;
  const chars = arr.reduce((s, i) => s + count(i), 0);
  const tokens = arr.reduce((s, i) => s + estimateTokens(i.text), 0);
  $('#pickedMeta').textContent = `${fmtNum(chars)} 字 · 约 ${fmtNum(tokens)} tokens`;
  $('#pickedEmpty').hidden = arr.length > 0;

  arr.forEach((it, idx) => {
    const li = document.createElement('li');
    const n = document.createElement('span'); n.className = 'n'; n.textContent = idx + 1;
    const t = document.createElement('span'); t.className = 't';
    t.textContent = `${it.source}｜${preview(it.text, 40)}`;
    const mv = document.createElement('div'); mv.className = 'mv';
    const up = document.createElement('button'); up.type = 'button'; up.textContent = '↑';
    up.setAttribute('aria-label', '上移');
    up.addEventListener('click', () => { if (idx > 0) { [S.picked[idx - 1], S.picked[idx]] = [S.picked[idx], S.picked[idx - 1]]; renderPicked(); renderOut(); } });
    const dn = document.createElement('button'); dn.type = 'button'; dn.textContent = '↓';
    dn.setAttribute('aria-label', '下移');
    dn.addEventListener('click', () => { if (idx < S.picked.length - 1) { [S.picked[idx + 1], S.picked[idx]] = [S.picked[idx], S.picked[idx + 1]]; renderPicked(); renderOut(); } });
    const rm = document.createElement('button'); rm.type = 'button'; rm.textContent = '✕';
    rm.setAttribute('aria-label', '移出');
    rm.addEventListener('click', () => { S.picked = S.picked.filter(x => x !== it.id); renderPicked(); renderOut(); renderInbox(); });
    mv.append(up, dn, rm);
    li.append(n, t, mv);
    box.appendChild(li);
  });
}

function currentTpl() {
  return TEMPLATES.find(t => t.id === S.settings.tpl) || TEMPLATES[0];
}

let outT;
function renderOut() {
  clearTimeout(outT);
  outT = setTimeout(renderOutNow, 40);
}

function renderOutNow() {
  const items = pickedItems();
  const { text, parts } = buildPrompt(items, {
    tpl: S.settings.tpl,
    extra: $('#extra').value,
    chunkSize: S.settings.chunkSize,
    custom: S.settings.custom
  });
  const marked = S.settings.chunkMark ? withMarks(parts) : parts;
  S.out = { text: items.length ? marked.join('\n\n') : '', parts: marked };

  $('#out').value = S.out.text;
  const total = countChars(S.out.text);
  $('#outStat').textContent = `${fmtNum(total)} 字 · ${parts.length} 段`;

  const card = $('#partsCard');
  card.hidden = parts.length < 2 || !items.length;
  $('#partsTag').textContent = `${parts.length} 段`;
  const btns = $('#partsBtns');
  btns.textContent = '';
  if (!card.hidden) {
    marked.forEach((p, i) => {
      const b = document.createElement('button');
      b.type = 'button';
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

  $('#outHint').textContent = !items.length
    ? ''
    : parts.length > 1
      ? `超过 ${fmtNum(S.settings.chunkSize)} 字，已切段便于粘贴。整段复制不受限，「复制全文」永远是全文。`
      : total > 8000
        ? `${fmtNum(total)} 字偏长，有些 App 会静默截断。发完核对一下最后一句还在不在。`
        : '可以整段复制，也能直接推给别的 App。';
}

/* ---------- 渲染：更多 ---------- */
function renderQuotas() {
  const box = $('#quotas');
  box.textContent = '';
  $('#quotaDate').textContent = todayKey().replace(/-/g, '.');
  (S.settings.quotas || []).forEach(q => {
    const row = document.createElement('div');
    row.className = 'quota' + (q.used >= q.limit ? ' out' : '');
    const name = document.createElement('span'); name.className = 'name'; name.textContent = q.name;
    const minus = document.createElement('button'); minus.type = 'button'; minus.textContent = '−'; minus.setAttribute('aria-label', '减一次');
    minus.addEventListener('click', () => { q.used = Math.max(0, q.used - 1); saveSettings(); renderQuotas(); });
    const num = document.createElement('span'); num.className = 'num';
    num.innerHTML = `已用 <b>${q.used}</b> / ${q.limit}`;
    const plus = document.createElement('button'); plus.type = 'button'; plus.textContent = '+'; plus.setAttribute('aria-label', '记一次');
    plus.addEventListener('click', () => { q.used = Math.min(999, q.used + 1); saveSettings(); renderQuotas(); });
    row.append(name, minus, num, plus);
    box.appendChild(row);
  });
  const outs = (S.settings.quotas || []).filter(q => q.used >= q.limit);
  $('#quotaHint').textContent = outs.length
    ? `${outs.map(q => q.name).join('、')} 今天文件额度用完了。改用文本模式：把内容当正文发，不占附件次数。`
    : '点「+」记一次上传。';
}

async function renderDiag() {
  const box = $('#diagBox');
  const trashN = S.items.filter(i => i.deleted).length;
  const dupExtra = [...S.dups.values()].filter(n => n > 1).reduce((s, n) => s + n - 1, 0);
  let used = '—', quota = '—', persisted = null, snap = null, lastExport = 0;
  try {
    if (navigator.storage && navigator.storage.estimate) {
      const e = await navigator.storage.estimate();
      used = fmtBytes(e.usage || 0);
      quota = fmtBytes(e.quota || 0);
    }
    if (navigator.storage && navigator.storage.persisted) persisted = await navigator.storage.persisted();
  } catch (_) {}
  try { snap = await db.kvGet('snapshot', null); } catch (_) {}
  try { lastExport = await db.kvGet('lastExport', 0); } catch (_) {}

  const rows = [
    ['条目', `${live().length} 条 · ${fmtNum(S.totalChars)} 字`],
    ['回收站', `${trashN} 条`],
    ['重复', dupExtra ? `${dupExtra} 条可合并` : '没有'],
    ['占用', `${used}${quota !== '—' ? ' / ' + quota : ''}`],
    ['常驻存储', persisted === null ? '不支持查询' : persisted ? '已授权' : '未授权'],
    ['导入前快照', snap ? stamp(snap.at) : '没有'],
    ['上次导出', lastExport ? stamp(lastExport) : '从未']
  ];
  box.textContent = '';
  rows.forEach(([k, v]) => {
    const d = document.createElement('div'); d.className = 'diagrow';
    const a = document.createElement('span'); a.textContent = k;
    const b = document.createElement('b'); b.textContent = v;
    d.append(a, b); box.appendChild(d);
  });
  $('#diagTag').textContent = `${live().length} 条`;
  $('#diagHint').textContent = '';
}

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n >= 100 || i === 0 ? 0 : 1)} ${u[i]}`;
}

function renderTrash() {
  const box = $('#trashList');
  box.textContent = '';
  const arr = S.items.filter(i => i.deleted).sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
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
    const b1 = document.createElement('button'); b1.type = 'button'; b1.textContent = '恢复';
    b1.addEventListener('click', async () => { await updateItem(it, { deleted: false, deletedAt: 0 }); renderAll(); });
    const b2 = document.createElement('button'); b2.type = 'button'; b2.className = 'del'; b2.textContent = '彻底删';
    b2.addEventListener('click', async () => {
      await db.del(it.id);
      S.items = S.items.filter(x => x.id !== it.id);
      recount(); renderAll();
    });
    acts.append(b1, b2);
    body.append(meta, txt, acts);
    el.appendChild(body);
    box.appendChild(el);
  });
}

function renderAll() {
  renderTagChips();
  renderInbox();
  renderPicked();
  renderOut();
  renderQuotas();
  renderTrash();
  renderDiag();
  $('#backupTag').textContent = '';
}

/* ---------- 视图 ---------- */
function switchView(v) {
  S.view = v;
  document.body.dataset.view = v;
  $$('.view').forEach(s => { s.hidden = s.dataset.view !== v; });
  $$('.tab').forEach(b => b.classList.toggle('on', b.dataset.go === v));
  renderBatch();
  window.scrollTo({ top: 0 });
}

/* ---------- 分享 ---------- */
async function handlePendingShares() {
  let shares = [];
  try { shares = await db.pendingShares(); } catch (_) { return; }
  if (!shares.length) return;
  let n = 0;
  for (const s of shares) {
    const text = (s.text || '').trim();
    if (!text) continue;
    await createItem({ text: s.text, source: '分享', note: '来自系统分享' });
    n++;
  }
  await db.clearShares();
  renderAll();
  if (n) {
    switchView('inbox');
    toast(`已收拢 ${n} 条分享内容`);
  }
}

function parseShare() {
  const u = new URL(location.href);
  const raw = [u.searchParams.get('text'), u.searchParams.get('title'), u.searchParams.get('url')]
    .filter(Boolean).join('\n');
  if (!raw) return;
  history.replaceState(null, '', location.pathname);
  if (S.settings.autoShare) {
    createItem({ text: raw, source: '分享' }).then(it => {
      renderAll();
      switchView('inbox');
      toast('已收拢 1 条分享内容', {
        action: { label: '撤销', fn: async () => { await updateItem(it, { deleted: true, deletedAt: Date.now() }); renderAll(); } }
      });
    }).catch(() => toast('分享内容没存上，空间可能不够'));
  } else {
    $('#capText').value = raw;
    switchView('capture');
    updateCapCount();
    toast('收到分享内容，点「存入收件箱」');
  }
}

/* ---------- 批量 ---------- */
async function batchTag() {
  const res = await ask({
    title: `给 ${S.picked.length} 条加标签`,
    body: '已有的标签会保留，新标签追加。',
    input: { placeholder: '论文 待核实' },
    actions: [
      { label: '加上', value: 'go', kind: 'primary' },
      { label: '取消', value: 'cancel' }
    ]
  });
  if (res.value !== 'go') return;
  const add = parseTags(res.input);
  if (!add.length) { toast('没填标签'); return; }
  for (const it of pickedItems()) {
    const tags = [...new Set([...(it.tags || []), ...add])];
    await updateItem(it, { tags });
  }
  renderAll();
  toast(`已给 ${S.picked.length} 条加标签`);
}

async function batchPin() {
  const arr = pickedItems();
  const allPinned = arr.every(i => i.pinned);
  for (const it of arr) await updateItem(it, { pinned: !allPinned });
  renderAll();
  toast(allPinned ? '已取消置顶' : '已置顶');
}

async function batchCollapse() {
  const arr = pickedItems().slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (arr.length < 2) return;
  const res = await ask({
    title: `把 ${arr.length} 条并成一条？`,
    body: `按当前顺序拼成一条，原来的 ${arr.length} 条会进回收站（7 天内可恢复）。`,
    actions: [
      { label: '并成一条', value: 'go', kind: 'primary' },
      { label: '取消', value: 'cancel' }
    ]
  });
  if (res.value !== 'go') return;
  const text = arr.map((it, i) => `--- ${i + 1} · ${it.source} · ${stamp(it.createdAt)} ---\n${it.text}`).join('\n\n');
  const merged = await createItem({
    text, source: '合并', note: `合并自 ${arr.length} 条`,
    tags: [...new Set(arr.flatMap(i => i.tags || []))],
    group: arr[0].group
  });
  for (const it of arr) await softDelete(it);
  S.picked = [merged.id];
  renderAll();
  toast('已并成一条');
}

async function batchDelete() {
  const arr = pickedItems();
  const res = await ask({
    title: `删除 ${arr.length} 条？`,
    body: '会先放进回收站，7 天内可以恢复。',
    actions: [
      { label: '删除', value: 'go', kind: 'danger' },
      { label: '取消', value: 'cancel' }
    ]
  });
  if (res.value !== 'go') return;
  for (const it of arr) await softDelete(it);
  S.picked = [];
  renderAll();
  toast('已进回收站');
}

function batchExport() {
  const arr = pickedItems();
  if (!arr.length) return;
  const md = arr.map(it => {
    const tags = (it.tags || []).length ? `\n标签：${it.tags.join(' ')}` : '';
    return `## ${it.source} · ${stamp(it.createdAt)}${tags}\n\n${it.text}`;
  }).join('\n\n---\n\n');
  download(`收拢-所选-${stamp(Date.now()).replace(/[: ]/g, '-')}.md`, md, 'text/markdown;charset=utf-8');
  toast(`已导出 ${arr.length} 条`);
}

/* ---------- 查重 ---------- */
function dupGroups() {
  const m = new Map();
  live().forEach(it => {
    const h = it.h || hashText(it.text);
    if (!m.has(h)) m.set(h, []);
    m.get(h).push(it);
  });
  return [...m.values()].filter(g => g.length > 1);
}

async function dedupe() {
  const groups = dupGroups();
  if (!groups.length) { toast('没有重复内容'); return; }
  const extra = groups.reduce((s, g) => s + g.length - 1, 0);
  const res = await ask({
    title: `有 ${extra} 条重复`,
    body: `分属 ${groups.length} 组。合并时保留每组最早那条，标签取并集，其余备注并进「补充说明」，剩下的进回收站。`,
    actions: [
      { label: `合并 ${extra} 条`, value: 'go', kind: 'primary' },
      { label: '取消', value: 'cancel' }
    ]
  });
  if (res.value !== 'go') return;
  let merged = 0;
  for (const g of groups) {
    const arr = g.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    const keep = arr[0];
    const rest = arr.slice(1);
    const tags = [...new Set(arr.flatMap(i => i.tags || []))];
    const note = [keep.note, ...rest.map(i => `${i.source}${i.note ? '（' + i.note + '）' : ''}`)]
      .filter(Boolean).join('；重复：');
    await updateItem(keep, { tags, note });
    for (const it of rest) { await softDelete(it); merged++; }
  }
  S.picked = [];
  renderAll();
  toast(`合并了 ${merged} 条重复`);
}

/* ---------- 导入导出 ---------- */
async function exportJson() {
  const data = { app: 'shoulong', version: 2, exportedAt: Date.now(), items: S.items, settings: S.settings };
  download(`收拢备份-${todayKey()}.json`, JSON.stringify(data, null, 2), 'application/json');
  await db.kvSet('lastExport', Date.now());
  renderDiag();
  toast(`已导出 ${S.items.length} 条`);
}

async function exportMarkdown() {
  const arr = live().slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!arr.length) { toast('还没内容'); return; }
  const md = arr.map(it => {
    const tags = (it.tags || []).length ? `\n标签：${it.tags.join(' ')}` : '';
    const note = it.note ? `\n说明：${it.note}` : '';
    return `## ${it.source} · ${stamp(it.createdAt)}${tags}${note}\n\n${it.text}`;
  }).join('\n\n---\n\n');
  download(`收拢-全部-${todayKey()}.md`, `# 收拢 · ${todayKey()}\n\n${md}\n`, 'text/markdown;charset=utf-8');
  await db.kvSet('lastExport', Date.now());
  renderDiag();
  toast(`已导出 ${arr.length} 条`);
}

function normalizeImported(it) {
  const out = { ...it };
  if (!out.id) out.id = uid();
  if (typeof out.text !== 'string') out.text = String(out.text || '');
  out.source = out.source || '其他';
  out.note = out.note || '';
  out.group = out.group || '';
  out.tags = Array.isArray(out.tags) ? out.tags : parseTags(out.tags);
  out.turn = Number(out.turn) || 0;
  out.createdAt = Number(out.createdAt) || Date.now();
  out.updatedAt = Number(out.updatedAt) || out.createdAt;
  out.pinned = !!out.pinned;
  out.deleted = !!out.deleted;
  out.deletedAt = Number(out.deletedAt) || 0;
  out.seq = Number(out.seq) || 0;
  out.h = hashText(out.text);
  return out;
}

async function snapshot() {
  await db.kvSet('snapshot', {
    at: Date.now(),
    items: S.items.map(i => ({ ...i })),
    settings: JSON.parse(JSON.stringify(S.settings))
  });
}

async function importFile(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch (_) { toast('这个文件不是 JSON'); return; }

  const incoming = (Array.isArray(data.items) ? data.items : []).map(normalizeImported);
  if (!incoming.length) { toast('这个备份里没有内容'); return; }

  const map = new Map(S.items.map(i => [i.id, i]));
  let added = 0, newer = 0, older = 0;
  for (const it of incoming) {
    const old = map.get(it.id);
    if (!old) added++;
    else if ((it.updatedAt || 0) > (old.updatedAt || 0)) newer++;
    else older++;
  }

  const res = await ask({
    title: '导入备份',
    body: `包里 ${incoming.length} 条：新增 ${added}，比本地新 ${newer}，不比本地新 ${older}。\n导入前会自动存一份快照。`,
    actions: [
      { label: '合并（推荐）', value: 'merge', kind: 'primary' },
      { label: '包里的为准', value: 'pack' },
      { label: '整库替换', value: 'replace', kind: 'danger' },
      { label: '取消', value: 'cancel' }
    ]
  });
  if (res.value === 'cancel') return;

  await snapshot();

  if (res.value === 'replace') {
    S.items = incoming;
    if (data.settings) S.settings = { ...DEFAULTS, ...data.settings, quotas: data.settings.quotas || S.settings.quotas };
    await db.clear();
    await db.putMany(S.items);
    await db.kvSet('settings', S.settings);
  } else {
    const pack = res.value === 'pack';
    for (const it of incoming) {
      const old = map.get(it.id);
      if (!old) { S.items.push(it); continue; }
      if (pack || (it.updatedAt || 0) > (old.updatedAt || 0)) Object.assign(old, it);
    }
    S.items.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    await db.putMany(S.items);
    if (pack && data.settings) {
      S.settings = { ...S.settings, tpl: data.settings.tpl || S.settings.tpl, custom: data.settings.custom || '' };
      await db.kvSet('settings', S.settings);
    }
  }
  fixSeq();
  recount();
  S.picked = [];
  renderAll();
  toast(`导入完成：新增 ${added}，更新 ${newer}`);
}

/* ---------- 事件 ---------- */
function bind() {
  $$('.tab').forEach(b => b.addEventListener('click', () => switchView(b.dataset.go)));
  $('#batchGo').addEventListener('click', () => { switchView('compose'); renderPicked(); renderOutNow(); });
  $('#batchbar').addEventListener('click', async e => {
    const b = e.target.closest('[data-batch]');
    if (!b) return;
    const act = b.dataset.batch;
    if (act === 'tag') batchTag();
    else if (act === 'pin') batchPin();
    else if (act === 'collapse') batchCollapse();
    else if (act === 'export') batchExport();
    else if (act === 'del') batchDelete();
    else if (act === 'clear') { S.picked = []; renderAll(); }
  });

  let searchT;
  $('#search').addEventListener('input', e => {
    clearTimeout(searchT);
    searchT = setTimeout(() => { S.q = e.target.value; S.limit = PAGE; renderInbox(); }, 140);
  });
  $('#sortSel').addEventListener('change', e => {
    S.settings.sort = e.target.value; saveSettings();
    S.limit = PAGE; renderInbox();
  });
  $('#filterChips').addEventListener('click', e => {
    const b = e.target.closest('.chip');
    if (!b) return;
    $$('#filterChips .chip').forEach(x => x.classList.toggle('on', x === b));
    S.filter = b.dataset.filter;
    S.limit = PAGE;
    renderInbox();
  });
  $('#loadMore').addEventListener('click', () => { S.limit += PAGE; renderInbox(); });

  // 抓取
  const cap = $('#capText');
  const saved = localStorage.getItem('shoulong.draft');
  if (saved) cap.value = saved;
  cap.addEventListener('input', () => {
    localStorage.setItem('shoulong.draft', cap.value);
    updateCapCount();
  });
  cap.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') { e.preventDefault(); $('#capSave').click(); }
  });

  const srcBox = $('#capSources');
  SOURCES.forEach((s, i) => {
    const b = document.createElement('button');
    b.type = 'button';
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
      toast(`已读入 ${fmtNum(countChars(t))} 字`);
    } catch (_) {
      cap.focus();
      toast('这个页面不给读剪贴板，长按输入框手动粘贴', { ms: 3000 });
    }
  });

  $('#capSave').addEventListener('click', async () => {
    const text = cap.value;
    if (!text.trim()) { toast('先放点内容进来'); cap.focus(); return; }
    const srcBtn = $('#capSources .chip.on');
    const data = {
      text,
      source: $('#capSpeaker').value.trim() || (srcBtn ? srcBtn.textContent : '其他'),
      note: $('#capNote').value.trim(),
      tags: parseTags($('#capTags').value)
    };
    const dup = findDuplicate(text);
    if (dup) {
      const choice = await ask({
        title: '这条已经收过了',
        body: `${dup.source} · ${stamp(dup.createdAt)}\n${preview(dup.text, 80)}`,
        actions: [
          { label: '跳到已有的', value: 'open', kind: 'primary' },
          { label: '并入已有（补标签/备注）', value: 'merge' },
          { label: '仍存为新条目', value: 'new' },
          { label: '取消', value: 'cancel' }
        ]
      });
      if (choice.value === 'cancel') return;
      if (choice.value === 'open') {
        S.picked = [...new Set([...S.picked, dup.id])];
        renderAll(); switchView('inbox');
        toast('已选中的那条在收件箱里');
        return;
      }
      if (choice.value === 'merge') {
        await updateItem(dup, {
          tags: [...new Set([...(dup.tags || []), ...data.tags])],
          note: dup.note && data.note ? dup.note + '；' + data.note : (data.note || dup.note)
        });
        S.picked = [...new Set([...S.picked, dup.id])];
        cap.value = ''; localStorage.removeItem('shoulong.draft');
        $('#capNote').value = ''; $('#capTags').value = '';
        updateCapCount(); renderAll();
        toast('已并进已有的那条');
        return;
      }
    }
    let it;
    try {
      it = await createItem(data);
    } catch (_) {
      toast('写入失败：本地空间可能不够，先导出备份');
      return;
    }
    cap.value = '';
    localStorage.removeItem('shoulong.draft');
    $('#capNote').value = ''; $('#capTags').value = ''; $('#capSpeaker').value = '';
    updateCapCount();
    renderAll();
    toast(`已存入收件箱 · ${fmtNum(count(it))} 字`, {
      action: { label: '撤销', fn: async () => { await softDelete(it); renderAll(); } }
    });
    if (S.settings.autoInbox) switchView('inbox');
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
  $('#ocrSave').addEventListener('click', async () => {
    const text = $('#ocrOut').value;
    if (!text.trim()) { toast('先识别或粘贴一段'); return; }
    const dup = findDuplicate(text);
    if (dup) {
      const r = await ask({
        title: '这段已经收过了',
        body: `${dup.source} · ${stamp(dup.createdAt)}`,
        actions: [
          { label: '跳到已有的', value: 'open', kind: 'primary' },
          { label: '仍存为新条目', value: 'new' },
          { label: '取消', value: 'cancel' }
        ]
      });
      if (r.value === 'cancel') return;
      if (r.value === 'open') { S.picked = [...new Set([...S.picked, dup.id])]; renderAll(); switchView('inbox'); return; }
    }
    try {
      await createItem({
        text,
        source: $('#ocrSpeaker').value.trim() || '截图',
        tags: parseTags($('#ocrTags').value)
      });
    } catch (_) { toast('写入失败，空间可能不够'); return; }
    $('#ocrOut').value = ''; $('#ocrTags').value = '';
    $('#ocrStat').textContent = '';
    renderAll();
    toast('截图取字已存入收件箱');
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
  $('#customTpl').value = S.settings.custom || '';
  $('#customWrap').hidden = S.settings.tpl !== 'custom';

  sel.addEventListener('change', () => {
    S.settings.tpl = sel.value;
    saveSettings();
    $('#tplDesc').textContent = currentTpl().desc;
    $('#customWrap').hidden = sel.value !== 'custom';
    renderOutNow();
  });
  let customT;
  $('#customTpl').addEventListener('input', () => {
    S.settings.custom = $('#customTpl').value;
    clearTimeout(customT);
    customT = setTimeout(() => {
      saveSettings();
      $('#customStat').textContent = '已保存';
      renderOutNow();
    }, 300);
  });
  $('#customReset').addEventListener('click', () => {
    $('#customTpl').value = '';
    S.settings.custom = '';
    saveSettings();
    $('#customStat').textContent = '已恢复默认';
    renderOutNow();
  });

  let extraT;
  $('#extra').addEventListener('input', () => {
    clearTimeout(extraT);
    extraT = setTimeout(renderOutNow, 180);
  });
  $('#chunkSize').value = S.settings.chunkSize;
  $('#chunkSize').addEventListener('input', e => {
    S.settings.chunkSize = Math.max(300, Number(e.target.value) || 3000);
    saveSettings(); renderOutNow();
  });
  $('#chunkMark').checked = S.settings.chunkMark;
  $('#chunkMark').addEventListener('change', e => {
    S.settings.chunkMark = e.target.checked; saveSettings(); renderOutNow();
  });

  $('#clearPicked').addEventListener('click', () => { S.picked = []; renderAll(); });
  $('#pickRecent').addEventListener('click', () => {
    const arr = live().slice().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, 3).reverse();
    S.picked = arr.map(i => i.id);
    renderAll();
  });
  $('#pickAll').addEventListener('click', () => {
    const t0 = startOfToday();
    S.picked = live().filter(i => (i.createdAt || 0) >= t0).map(i => i.id);
    renderAll();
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

  // 页面内悬浮快速录入
  const quickPanel = $('#quickPanel');
  const fab = $('#quickFab');
  const savedPos = localStorage.getItem('shoulong.fab');
  if (savedPos) {
    try {
      const p = JSON.parse(savedPos);
      fab.style.left = p.left + 'px'; fab.style.top = p.top + 'px';
      fab.style.right = 'auto'; fab.style.bottom = 'auto';
    } catch (_) {}
  }
  let suppressFabClick = false;
  fab.addEventListener('click', () => {
    if (suppressFabClick) { suppressFabClick = false; return; }
    quickPanel.hidden = !quickPanel.hidden;
    document.body.classList.toggle('quick-open', !quickPanel.hidden);
    if (!quickPanel.hidden) $('#quickSpeaker').focus();
  });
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
    const l = Math.max(4, Math.min(innerWidth - 58, drag.left + dx));
    const t = Math.max(4, Math.min(innerHeight - 62, drag.top + dy));
    fab.style.left = l + 'px';
    fab.style.top = t + 'px';
    fab.style.right = 'auto'; fab.style.bottom = 'auto';
  });
  fab.addEventListener('pointerup', () => {
    if (drag && drag.moved) {
      suppressFabClick = true;
      localStorage.setItem('shoulong.fab', JSON.stringify({ left: fab.offsetLeft, top: fab.offsetTop }));
    }
    drag = null;
  });
  fab.addEventListener('pointercancel', () => { drag = null; });
  $('#quickClose').addEventListener('click', () => { quickPanel.hidden = true; document.body.classList.remove('quick-open'); });
  $('#quickClip').addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t) { toast('剪贴板是空的'); return; }
      $('#quickText').value = t;
      toast(`已读入 ${fmtNum(countChars(t))} 字`);
    } catch (_) { $('#quickText').focus(); toast('读不到剪贴板，长按输入框粘贴', { ms: 3000 }); }
  });
  $('#quickSave').addEventListener('click', async () => {
    const text = $('#quickText').value;
    if (!text.trim()) { toast('先放入一段内容'); $('#quickText').focus(); return; }
    const speaker = $('#quickSpeaker').value.trim() || '其他';
    const dup = findDuplicate(text);
    if (dup) {
      const r = await ask({
        title: '这段已经收过了',
        body: `${dup.source} · ${stamp(dup.createdAt)}`,
        actions: [
          { label: '跳到已有的', value: 'open', kind: 'primary' },
          { label: '仍存为新条目', value: 'new' },
          { label: '取消', value: 'cancel' }
        ]
      });
      if (r.value === 'cancel') return;
      if (r.value === 'open') {
        S.picked = [...new Set([...S.picked, dup.id])];
        quickPanel.hidden = true;
        document.body.classList.remove('quick-open');
        renderAll(); switchView('inbox'); return;
      }
    }
    try {
      await createItem({ text, source: speaker, note: $('#quickNote').value.trim(), tags: parseTags($('#quickTags').value) });
    } catch (_) { toast('写入失败，空间可能不够'); return; }
    $('#quickText').value = '';
    $('#quickNote').value = '';
    $('#quickTags').value = '';
    renderAll();
    quickPanel.hidden = true;
    document.body.classList.remove('quick-open');
    toast('已收拢：' + speaker);
  });
  $('#quickGoInbox').addEventListener('click', () => {
    quickPanel.hidden = true;
    document.body.classList.remove('quick-open');
    switchView('inbox');
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !quickPanel.hidden) {
      quickPanel.hidden = true;
      document.body.classList.remove('quick-open');
    }
  });

  // 更多
  $('#expJson').addEventListener('click', exportJson);
  $('#expMd').addEventListener('click', exportMarkdown);
  $('#impJson').addEventListener('click', () => $('#impFile').click());
  $('#impFile').addEventListener('change', async e => {
    const f = e.target.files && e.target.files[0];
    e.target.value = '';
    if (f) importFile(f);
  });
  $('#dedupeBtn').addEventListener('click', dedupe);
  $('#persistBtn').addEventListener('click', async () => {
    if (!navigator.storage || !navigator.storage.persist) { toast('这个浏览器不支持常驻存储'); return; }
    const ok = await navigator.storage.persist();
    toast(ok ? '已申请常驻存储，清理缓存时不容易被删' : '系统没同意，仍可用，但清缓存会丢');
    renderDiag();
  });
  $('#snapshotBtn').addEventListener('click', async () => {
    const snap = await db.kvGet('snapshot', null);
    if (!snap) { toast('还没有快照，导入时会自动生成'); return; }
    const r = await ask({
      title: '回到导入前？',
      body: `快照时间 ${stamp(snap.at)}，共 ${snap.items.length} 条。当前 ${S.items.length} 条会被替换。`,
      actions: [
        { label: '恢复快照', value: 'go', kind: 'danger' },
        { label: '取消', value: 'cancel' }
      ]
    });
    if (r.value !== 'go') return;
    await db.clear();
    S.items = snap.items.map(normalizeImported);
    await db.putMany(S.items);
    if (snap.settings) { S.settings = { ...DEFAULTS, ...snap.settings }; await db.kvSet('settings', S.settings); }
    fixSeq(); recount(); renderAll();
    toast('已恢复');
  });
  $('#trashClear').addEventListener('click', async () => {
    const arr = S.items.filter(i => i.deleted);
    if (!arr.length) { toast('回收站是空的'); return; }
    const r = await ask({
      title: `彻底清掉 ${arr.length} 条？`,
      body: '这一步不能撤销。',
      actions: [
        { label: '清空', value: 'go', kind: 'danger' },
        { label: '取消', value: 'cancel' }
      ]
    });
    if (r.value !== 'go') return;
    for (const it of arr) await db.del(it.id);
    S.items = S.items.filter(i => !i.deleted);
    recount(); renderAll();
    toast('回收站已清空');
  });

  $('#autoShare').checked = S.settings.autoShare;
  $('#autoShare').addEventListener('change', e => { S.settings.autoShare = e.target.checked; saveSettings(); });
  $('#autoInbox').checked = S.settings.autoInbox;
  $('#autoInbox').addEventListener('change', e => { S.settings.autoInbox = e.target.checked; saveSettings(); });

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
        source: 'ChatGPT', tags: ['示例']
      },
      {
        text: '要注意的是，一次粘贴超过约 3000 字时，部分输入法会把整段当成一个组字缓冲区，删除时光标移动就会卡。建议按段落分段粘贴，每段之间等输入法提交一次。',
        source: 'Claude', tags: ['示例']
      },
      {
        text: '第三方 OCR 在私密频道截图上的识别率取决于字号和对比度。中文横排、字号大于 14px 时通常在 90% 以上；竖排或带背景图的会明显下降。',
        source: 'Grok', tags: ['示例']
      }
    ];
    for (const d of demo) await createItem(d);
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
  $('#sortSel').value = S.settings.sort || 'new';
  await handlePendingShares();
  parseShare();
  switchView(S.view);
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

// 调试口：自动化测试和「塞数据」时用，不参与界面
window.__sl = { S, createItem, renderAll, visibleItems, updateItem };

boot();

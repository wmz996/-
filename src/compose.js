// 模板 + 分段 + 文本工具，纯函数，方便单测

export const TEMPLATES = [
  {
    id: 'verify',
    name: '互验：让它们互相挑错',
    desc: '把几家的回答并排交给一个 AI，让它找分歧、找编造、给结论。',
    build: (blocks, extra) => [
      '我把同一个问题分别问了几个 AI，下面是各自的回答。请你做一次交叉核验。',
      '',
      '要求：',
      '1. 先列出它们结论真正不一致的地方（不要泛泛而谈，要具体到句子）；',
      '2. 判断哪一方更可能是对的，依据是什么；指出任何一方的事实错误或编造；',
      '3. 给出你自己综合后的结论；',
      '4. 明确说出还有哪些信息缺失、需要我补充。',
      '',
      '---- 以下是各家的原始回答 ----',
      '',
      blocks,
      extra ? '\n---- 另外 ----\n' + extra : ''
    ].join('\n')
  },
  {
    id: 'compare',
    name: '对比表：拉到一张表里',
    desc: '让 AI 把几家的观点压成一张对照表，适合快速看差异。',
    build: (blocks, extra) => [
      '下面是我从几个 AI 那里收来的回答。请把它们整理成一张对比表。',
      '',
      '表格列：来源 / 核心结论 / 关键依据 / 明显的风险或没说的前提。',
      '要求：一格一句，不要复述整段；来源之间结论相同的合并成一行并注明；',
      '表格下面再用三句话写：它们真正分歧在哪、哪边更可信、我还该去核实什么。',
      '',
      blocks,
      extra ? '\n---- 补充要求 ----\n' + extra : ''
    ].join('\n')
  },
  {
    id: 'relay',
    name: '接力：把对话搬给下一个 AI',
    desc: '保留上一家的上下文和轮次，接着往下聊，不用重讲一遍。',
    build: (blocks, extra) => [
      '这是我之前和另一个 AI 的对话记录（含轮次）。请先读懂上下文，然后接着回答我最后的问题。',
      '如果记录里前面的结论有问题，直接指出来再答，不用迁就。',
      '',
      '---- 对话记录 ----',
      '',
      blocks,
      extra ? '\n---- 我的新问题 ----\n' + extra : '\n---- 我的新问题 ----\n（在这里补）'
    ].join('\n')
  },
  {
    id: 'merge',
    name: '纯拼接：原样打包',
    desc: '不加任何指令，只按顺序把内容拼起来，自己再补话。',
    build: (blocks, extra) => [blocks, extra ? '\n' + extra : ''].join('')
  },
  {
    id: 'digest',
    name: '压成摘要：省额度用',
    desc: '让 AI 先把这一大坨压成要点（带数字和结论），后面再拿摘要去问。',
    build: (blocks, extra) => [
      '把下面的内容压缩成不超过 400 字的要点，保留所有数字、专有名词和结论，删掉客套和重复。',
      '输出用短句列表，不要加评论。',
      '',
      blocks,
      extra ? '\n补充要求：' + extra : ''
    ].join('\n')
  },
  {
    id: 'custom',
    name: '自定义（下面就地改）',
    desc: '用 {{blocks}} 放拼接好的内容，{{extra}} 放你补的那句。改完自动记住。',
    build: (blocks, extra, custom) => {
      const t = (custom && custom.trim()) || '{{blocks}}\n\n{{extra}}';
      return t.replace(/\{\{blocks\}\}/g, blocks).replace(/\{\{extra\}\}/g, extra || '');
    }
  }
];

export const SOURCES = ['ChatGPT', 'Claude', 'Gemini', 'Grok', 'DeepSeek', 'Kimi', '豆包', '元宝', 'Perplexity', '电报', '微信', '分享', '其他'];

const pad = n => String(n).padStart(2, '0');
export function stamp(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function oneBlock(item, idx) {
  const meta = [`来源：${item.source || '未标注'}`];
  if (item.note) meta.push(`补充说明：${item.note}`);
  if (item.turn) meta.push(`轮次：第${item.turn}轮`);
  return `【第 ${idx + 1} 条】\n${meta.join('\n')}\n\n--- 原文开始 ---\n${item.text || ''}\n--- 原文结束 ---`;
}

export function buildBlocks(items) {
  const groups = new Map();
  items.forEach(it => {
    const g = it.group || '';
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(it);
  });
  if (groups.size === 1 && groups.has('')) {
    return items.map((it, i) => oneBlock(it, i)).join('\n\n');
  }
  const named = [...groups.keys()].filter(Boolean);
  const out = [];
  for (const [g, arr] of groups) {
    if (groups.size > 1 && g) out.push(`== 会话：${g} ==`);
    arr.forEach((it, i) => out.push(oneBlock(it, i)));
    out.push('');
  }
  return out.join('\n');
}

export function buildPrompt(items, opts = {}) {
  const tpl = TEMPLATES.find(t => t.id === (opts.tpl || 'verify')) || TEMPLATES[0];
  const blocks = buildBlocks(items);
  const text = tpl.build(blocks, opts.extra || '', opts.custom);
  return { text, parts: splitBalanced(text, opts.chunkSize || 3000) };
}

// 按段落 → 句子 → 硬切 逐级退化，尽量不让一段断在句子中间
export function splitBalanced(text, max = 3000) {
  max = Math.max(200, max | 0);
  if (text.length <= max) return [text];

  const units = [];
  for (const para of text.split(/\n{2,}/)) {
    if (para.length <= max) { units.push(para); continue; }
    for (const line of para.split('\n')) {
      if (line.length <= max) { units.push(line); continue; }
      let rest = line;
      while (rest.length > max) {
        const win = rest.slice(0, max);
        let cut = Math.max(
          win.lastIndexOf('。'), win.lastIndexOf('！'), win.lastIndexOf('？'),
          win.lastIndexOf('. '), win.lastIndexOf('; '), win.lastIndexOf('，')
        );
        if (cut < max * 0.5) cut = max - 1;
        units.push(rest.slice(0, cut + 1));
        rest = rest.slice(cut + 1);
      }
      if (rest) units.push(rest);
    }
  }

  const out = [];
  let cur = '';
  for (const u of units) {
    const joiner = cur ? (u.startsWith('\n') ? '' : '\n') : '';
    if ((cur + joiner + u).length > max && cur) {
      out.push(cur);
      cur = u;
    } else {
      cur = cur ? cur + joiner + u : u;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function withMarks(parts) {
  const n = parts.length;
  if (n <= 1) return parts;
  return parts.map((p, i) => `（${i + 1}/${n}）\n${p}`);
}

export const countChars = s => (s || '').replace(/\s/g, '').length;
export const fmtNum = n => n.toLocaleString('en-US');

export function preview(text, n = 90) {
  return (text || '').replace(/\s+/g, ' ').trim().slice(0, n);
}

// 内容指纹：去掉所有空白、统一大小写，用来找重复。纯函数，导入导出都能复算。
export function normalizeForHash(text) {
  return (text || '').replace(/\s+/g, '').toLowerCase();
}

export function hashText(text) {
  const s = normalizeForHash(text);
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + ':' + s.length.toString(36);
}

// 一条大杂烩拆成多条：优先认显式分隔（===、---、【第 N 条】、第 N 轮），
// 没有显式分隔时，只在段落平均够长、条数不多的情况下按空行拆。
export function splitItemText(text) {
  const t = (text || '').trim();
  if (!t) return [];

  const byMarker = t.split(/\n(?=\s*(?:={2,}|-{3,}|【[^】\n]{1,24}】|第\s*\d+\s*[轮条问答]))/)
    .map(s => s.trim()).filter(Boolean);
  if (byMarker.length > 1) return byMarker;

  const byPara = t.split(/\n\s*\n+/).map(s => s.trim()).filter(Boolean);
  if (byPara.length > 1 && byPara.length <= 40) {
    const avg = byPara.reduce((n, s) => n + s.length, 0) / byPara.length;
    // 短句堆叠（列表、对话碎片）不拆；成段的正文才拆
    if (avg >= 100 && byPara.every(s => s.length >= 24)) return byPara;
  }
  return [t];
}

// 粗略 token 估算：中日韩字符按 1 个算，其他按 4 字符 1 个
export function estimateTokens(text) {
  const s = text || '';
  let cjk = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if ((c >= 0x3400 && c <= 0x9fff) || (c >= 0xf900 && c <= 0xfaff)) cjk++;
  }
  return Math.max(1, Math.round(cjk + (s.length - cjk) / 4));
}

// 标签输入解析：中文逗号、英文逗号、顿号、空格都算分隔
export function parseTags(input) {
  return [...new Set(String(input || '')
    .split(/[,，、\s]+/)
    .map(s => s.replace(/^#+/, '').trim())
    .filter(s => s && s.length <= 24))].slice(0, 20);
}

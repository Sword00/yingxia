'use strict';
/**
 * 整页翻译（服务端驱动）
 *
 * 为什么放在服务端：页面里的 fetch 会被站点的 CSP 拦掉（`connect-src` 不在白名单里就 0ms 失败，
 * zyxinxi.com 这类站点就是这样）。这里改成「服务端通过 CDP 读页面 → 服务端发请求 → 再写回页面」，
 * 请求根本不经过页面，CSP 管不着。
 *
 * 用的是 Google 翻译的免费端点（和 Chrome 内置翻译同一套）：
 *   - translate_a/t?client=dict-chrome-ex  支持多个 q，一次翻多条短文本
 *   - translate_a/single?client=gtx        长文本分段，返回 [[["译文","原文"],...],...]
 */
const crypto = require('crypto');
const launcher = require('./launcher');
const { evaluate } = require('./cdp');

const MAX_CHARS_PER_REQ = 6000;   // 单次请求的原文上限
const MAX_ITEMS_PER_REQ = 60;
const MAX_PAGE_CHARS = 100000;    // 单页最多翻这么多字（再点一次会接着翻剩下的）
const MAX_ITEMS_PER_PAGE = 800;

/* ---------------- 页面里的脚本 ---------------- */

/** 收集可见文本节点（返回索引，写回时按索引定位） */
const COLLECT = `(() => {
  const SKIP = { SCRIPT:1, STYLE:1, NOSCRIPT:1, CODE:1, PRE:1, TEXTAREA:1, INPUT:1, SELECT:1,
    OPTION:1, SVG:1, CANVAS:1, IFRAME:1, VIDEO:1, AUDIO:1 };
  if (!document.body) return { count: 0, items: [], lang: '', cjk: 0 };
  const items = [];
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentNode;
      if (!p || SKIP[p.nodeName]) return NodeFilter.FILTER_REJECT;
      if (p.closest && p.closest('[data-pb-tr]')) return NodeFilter.FILTER_REJECT;
      if (p.closest && p.closest('[contenteditable="true"]')) return NodeFilter.FILTER_REJECT;
      const raw = n.nodeValue;
      if (!raw || !raw.trim()) return NodeFilter.FILTER_REJECT;
      const t = raw.trim();
      if (t.length < 2) return NodeFilter.FILTER_REJECT;
      // 只翻「有拉丁字母」的文本；纯中文/纯数字/纯符号跳过
      if (!/[A-Za-z\\u00C0-\\u024F]/.test(t)) return NodeFilter.FILTER_REJECT;
      if (/^[\\s\\d\\W]+$/.test(t)) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n, i = 0;
  while ((n = w.nextNode())) {
    n.__pbt = i;
    items.push({ i: i, text: n.nodeValue.trim().replace(/\\s+/g, ' ') });
    i++;
    if (items.length >= ${MAX_ITEMS_PER_PAGE}) break;
  }
  const body = document.body.innerText || '';
  const cjk = (body.match(/[\\u4e00-\\u9fa5]/g) || []).length;
  return {
    count: items.length,
    items: items,
    lang: (document.documentElement.lang || '').toLowerCase(),
    cjk: cjk,
    total: body.length,
    url: location.href,
    title: document.title,
  };
})()`;

/** 把译文写回页面
 *  · 双语模式：按「块元素」聚合——同一段里被 <a>/<b> 切碎的片段，译文拼成一句，
 *    整段译文插在段落末尾，读起来是「英文段落 + 中文段落」，而不是一句英文一句中文。
 *  · 替换模式：逐节点替换，保留原有排版（导航、按钮、表格都靠它）。
 */
function applyScript(items, mode) {
  const payload = JSON.stringify({ items, mode });
  return `(() => {
  const p = ${payload};
  const SEMANTIC = /^(P|LI|H[1-6]|TD|TH|DD|DT|BLOCKQUOTE|FIGCAPTION|SUMMARY)$/;
  const CONTAINER = /^(DIV|SECTION|ARTICLE|MAIN|ASIDE|HEADER|FOOTER|NAV)$/;
  // 往上找「最近的一个像段落的容器」：
  //   · P/LI/H1 这类语义段落直接用，长段落也要整段翻（否则会被切碎）
  //   · DIV 这类容器只在不太大（≤800 字）时用，避免把整页当一个块
  function blockOf(node) {
    let el = node.parentNode;
    while (el && el !== document.body && el.nodeType === 1) {
      if (SEMANTIC.test(el.nodeName)) return el;
      if (CONTAINER.test(el.nodeName) && (el.innerText || '').length <= 800) return el;
      el = el.parentNode;
    }
    return null;
  }
  const byIdx = new Map();
  for (const it of p.items) byIdx.set(it.i, it.text);
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  const groups = new Map();   // 块元素 -> [译文片段]
  const loose = [];           // 没有合适块祖先的文本
  let n, done = 0;
  while ((n = w.nextNode())) {
    if (n.__pbt === undefined) continue;
    const t = byIdx.get(n.__pbt);
    delete n.__pbt;
    if (!t) continue;
    if (p.mode === 'replace') {
      if (n.__pbo === undefined) n.__pbo = n.nodeValue;
      n.nodeValue = t;
      done++;
      continue;
    }
    const block = blockOf(n);
    if (block) {
      if (!groups.has(block)) groups.set(block, []);
      groups.get(block).push(t);
    } else {
      loose.push({ node: n, text: t });
    }
    done++;
  }
  for (const [el, parts] of groups) {
    if (el.querySelector('[data-pb-tr]')) continue;
    const s = document.createElement('span');
    s.setAttribute('data-pb-tr', '1');
    s.textContent = parts.join(' ');
    s.style.cssText = 'display:block;opacity:.92;margin:4px 0';
    el.appendChild(s);
  }
  for (const it of loose) {
    const s = document.createElement('span');
    s.setAttribute('data-pb-tr', '1');
    s.textContent = ' ' + it.text;
    s.style.opacity = '0.92';
    if (it.node.parentNode) it.node.parentNode.insertBefore(s, it.node.nextSibling);
  }
  return done;
})()`;
}

const RESTORE = `(() => {
  let n = 0;
  document.querySelectorAll('[data-pb-tr]').forEach((el) => { el.remove(); n++; });
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  let x, c = 0;
  while ((x = w.nextNode())) {
    if (x.__pbo !== undefined) { x.nodeValue = x.__pbo; delete x.__pbo; c++; }
  }
  return { removed: n, restored: c };
})()`;

/** 探测页面里还有没有译文（用来决定按钮显示「译中文」还是「还原原文」） */
const PROBE = `(() => {
  const inserted = document.querySelectorAll('[data-pb-tr]').length;
  let replaced = 0;
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, null);
  let n;
  while ((n = w.nextNode())) if (n.__pbo !== undefined) replaced++;
  return { inserted, replaced, url: location.href };
})()`;

/* ---------------- Google 翻译 ---------------- */
const cache = new Map(); // text -> 译文
const CACHE_MAX = 4000;

function cacheGet(t) { return cache.get(t); }
function cacheSet(t, v) {
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(t, v);
}

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

async function fetchJson(url, timeoutMs = 12000) {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error('Google 翻译返回 HTTP ' + res.status);
  return res.json();
}

/** 单条长文本：translate_a/single，返回分段拼接 */
async function translateLong(text, tl) {
  const u = 'https://clients5.google.com/translate_a/single?client=gtx&dt=t&sl=auto&tl=' + tl +
    '&q=' + encodeURIComponent(text);
  const j = await fetchJson(u);
  if (!j || !Array.isArray(j[0])) throw new Error('翻译返回格式异常');
  return j[0].map((seg) => (seg && seg[0]) || '').join('');
}

/** 一批短文本：POST 到 translate_a/t，一次最多几十条（GET 会撞 URL 长度限制）
 *  POST 返回 [[译文, 检测语言], ...]；GET 返回 ["译文", ...]，两种都兼容。 */
async function translateShort(texts, tl) {
  const body = new URLSearchParams();
  for (const t of texts) body.append('q', t);
  const res = await fetch('https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=auto&tl=' + tl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA },
    body: body.toString(),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error('Google 翻译返回 HTTP ' + res.status);
  const j = await res.json();
  if (Array.isArray(j) && j.length === texts.length) {
    return j.map((x) => {
      if (typeof x === 'string') return x;
      if (Array.isArray(x)) {
        // POST 每条是 [译文, 检测到的语言]，别把语言代码也拼进去
        if (typeof x[0] === 'string') return x[0];
        return x.map((seg) => (Array.isArray(seg) ? seg[0] : seg)).join('');
      }
      return String(x || '');
    });
  }
  if (typeof j === 'string' && texts.length === 1) return [j];
  throw new Error('批量翻译返回格式异常');
}

/**
 * 把一组文本翻成目标语言（自动分批 + 缓存）
 * @param {string[]} texts
 * @param {string} tl 目标语言，默认 zh-CN
 * @param {Function} [onProgress]
 */
async function translateTexts(texts, tl = 'zh-CN', onProgress) {
  const out = new Array(texts.length);
  const todo = [];
  for (let i = 0; i < texts.length; i++) {
    const t = texts[i];
    const hit = cacheGet(t);
    if (hit !== undefined) out[i] = hit;
    else todo.push({ i, t });
  }

  let done = 0;
  // 分批：按条数和字符数双限制
  let batch = [];
  let batchChars = 0;
  const flush = async () => {
    if (!batch.length) return;
    const group = batch;
    batch = [];
    batchChars = 0;
    try {
      const res = await translateShort(group.map((x) => x.t), tl);
      for (let k = 0; k < group.length; k++) {
        const v = res[k] == null ? '' : String(res[k]);
        out[group[k].i] = v;
        if (v) cacheSet(group[k].t, v);
      }
    } catch (e) {
      // 批量失败就退化成逐条，避免整页翻不出来
      for (const g of group) {
        try {
          const v = await translateLong(g.t, tl);
          out[g.i] = v;
          if (v) cacheSet(g.t, v);
        } catch { out[g.i] = ''; }
      }
    }
    done += group.length;
    if (onProgress) onProgress(done, todo.length);
    await new Promise((r) => setTimeout(r, 120)); // 轻微节流，别把免费端点打爆
  };

  for (const item of todo) {
    // 长文本单独走 single 端点（批量端点对超长 q 不友好）
    if (item.t.length > 600) {
      await flush();
      try {
        const v = await translateLong(item.t, tl);
        out[item.i] = v;
        if (v) cacheSet(item.t, v);
      } catch { out[item.i] = ''; }
      done++;
      if (onProgress) onProgress(done, todo.length);
      await new Promise((r) => setTimeout(r, 120));
      continue;
    }
    if (batch.length >= MAX_ITEMS_PER_REQ || batchChars + item.t.length > MAX_CHARS_PER_REQ) await flush();
    batch.push(item);
    batchChars += item.t.length + 3; // &q= 的额外开销
  }
  await flush();
  return out;
}

/* ---------------- 对外：翻译一个页面会话 ---------------- */
async function translatePageSession(cdp, sessionId, opts = {}) {
  const mode = opts.mode === 'replace' ? 'replace' : 'bilingual';
  const tl = opts.tl || 'zh-CN';
  const t0 = Date.now();

  const info = await evaluate(cdp, sessionId, COLLECT);
  if (!info || !info.count) {
    return { ok: true, url: info && info.url, skipped: '没有需要翻译的文本（页面可能已经是中文）', nodes: 0 };
  }

  // 已经是中文页面就不翻（cjk 占比超过 15% 视为中文页）
  const cjkRatio = info.total ? info.cjk / info.total : 0;
  if (!opts.force && cjkRatio > 0.15) {
    return { ok: true, url: info.url, skipped: '页面已经是中文（中文占比 ' + Math.round(cjkRatio * 100) + '%）', nodes: 0 };
  }

  let items = info.items;
  let chars = items.reduce((s, x) => s + x.text.length, 0);
  if (chars > MAX_PAGE_CHARS) {
    // 超长页面只翻前面一部分，避免一次点出几十个请求
    let acc = 0;
    const keep = [];
    for (const it of items) {
      if (acc + it.text.length > MAX_PAGE_CHARS) break;
      acc += it.text.length;
      keep.push(it);
    }
    items = keep;
    chars = acc;
  }

  const texts = await translateTexts(items.map((x) => x.text), tl);
  const pairs = [];
  for (let i = 0; i < items.length; i++) {
    const tr = (texts[i] || '').trim();
    if (tr && tr !== items[i].text) pairs.push({ i: items[i].i, text: tr });
  }
  if (!pairs.length) return { ok: true, url: info.url, skipped: '没有需要翻译的内容', nodes: 0 };

  const applied = await evaluate(cdp, sessionId, applyScript(pairs, mode));
  return {
    ok: true,
    url: info.url,
    title: info.title,
    lang: info.lang,
    nodes: applied || 0,
    chars,
    mode,
    ms: Date.now() - t0,
  };
}

/* ---------------- 对外：按环境操作 ---------------- */
function sessionOf(envId) {
  const s = launcher.running.get(envId);
  if (!s || !s.cdp) throw new Error('环境没有在运行');
  return s;
}

function isOurPage(url) {
  return /^(chrome|devtools|about|edge|chrome-extension):/i.test(url) ||
    /^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(url);
}

/** 找出这个环境里可以翻译的页面（排除我们自己的指纹页、chrome:// 等） */
async function pageTargets(cdp) {
  const { targetInfos = [] } = await cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
  return targetInfos.filter((t) => t.type === 'page' && /^https?:/i.test(t.url) && !isOurPage(t.url));
}

async function translateEnv(envId, opts = {}) {
  const s = sessionOf(envId);
  const targets = await pageTargets(s.cdp);
  if (!targets.length) throw new Error('这个环境里没有可翻译的网页（只有新标签页或本地页）');
  const only = opts.targetId ? targets.filter((t) => t.targetId === opts.targetId) : targets;
  const pages = [];
  for (const t of only) {
    const { sessionId } = await s.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })
      .catch(() => ({ sessionId: null }));
    if (!sessionId) { pages.push({ ok: false, url: t.url, error: '附加页面失败' }); continue; }
    try {
      pages.push(await translatePageSession(s.cdp, sessionId, opts));
    } catch (e) {
      pages.push({ ok: false, url: t.url, error: e.message });
    }
  }
  return pages;
}

async function restoreEnv(envId) {
  const s = sessionOf(envId);
  const targets = await pageTargets(s.cdp);
  let removed = 0;
  let restored = 0;
  for (const t of targets) {
    const { sessionId } = await s.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })
      .catch(() => ({ sessionId: null }));
    if (!sessionId) continue;
    try {
      const r = await evaluate(s.cdp, sessionId, RESTORE);
      removed += (r && r.removed) || 0;
      restored += (r && r.restored) || 0;
    } catch { /* 单个页面失败不影响其它页面 */ }
  }
  return { removed, restored };
}

/** 这个环境当前有没有译文（界面用它决定按钮显示什么） */
async function statusEnv(envId) {
  const s = launcher.running.get(envId);
  if (!s || !s.cdp) return { running: false, translated: false, nodes: 0, pages: [] };
  const targets = await pageTargets(s.cdp);
  const pages = [];
  for (const t of targets) {
    const { sessionId } = await s.cdp.send('Target.attachToTarget', { targetId: t.targetId, flatten: true })
      .catch(() => ({ sessionId: null }));
    if (!sessionId) continue;
    try {
      const r = await evaluate(s.cdp, sessionId, PROBE);
      pages.push({ url: t.url, inserted: r.inserted, replaced: r.replaced });
    } catch { pages.push({ url: t.url, inserted: 0, replaced: 0 }); }
  }
  const nodes = pages.reduce((a, p) => a + p.inserted + p.replaced, 0);
  return { running: true, translated: nodes > 0, nodes, pages };
}

module.exports = {
  translateEnv, restoreEnv, statusEnv, translatePageSession, translateTexts,
  COLLECT, RESTORE, isOurPage,
};

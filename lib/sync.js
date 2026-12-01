'use strict';
/**
 * 同步操作（同步器）
 *
 * 原理：在「主控」环境的页面里注入监听脚本，把鼠标/键盘事件通过 CDP 的 binding
 * 回传到本地服务，再由服务用 Input.dispatch* 转发给其他环境。
 *
 * 已知限制（写在这里免得踩坑）：
 * - 只同步「同一站点、窗口尺寸相近」的场景，坐标是直接照搬的，不做缩放换算；
 * - 只监听页面内的 DOM 事件，浏览器自身 UI（地址栏、标签栏）的操作同步不了；
 * - 输入法组字、拖拽、文件选择这类复杂交互不同步。
 */
const { CDP } = require('./cdp');
const launcher = require('./launcher');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DATA_DIR } = require('./db');

let agent = null;

function agentPath() {
  const cands = [
    path.join(__dirname, '..', 'SyncAgent.exe'),
    path.join(__dirname, '..', 'build', 'SyncAgent.exe'),
  ];
  for (const p of cands) if (fs.existsSync(p)) return p;
  return null;
}

/** 启动全窗口同步代理：负责浏览器界面部分（工具栏/标签栏），页面内容仍走 CDP */
function startAgent(masterPid, targetPids, chromeHeight) {
  const exe = agentPath();
  if (!exe || !masterPid || !targetPids.length) return null;
  try {
    const conf = path.join(DATA_DIR, 'sync-agent.conf');
    fs.writeFileSync(conf,
      'master=' + masterPid + '\n' +
      'targets=' + targetPids.join(',') + '\n' +
      'chrome=' + Math.round(chromeHeight || 87) + '\n', 'utf8');
    agent = spawn(exe, [conf], { stdio: 'ignore', detached: false });
    agent.on('exit', () => { agent = null; });
    return agent;
  } catch { return null; }
}

function stopAgent() {
  if (!agent) return;
  try { spawn('taskkill', ['/PID', String(agent.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  agent = null;
  try { fs.unlinkSync(path.join(DATA_DIR, 'sync-agent.conf')); } catch {}
}

let state = null; // { master, masterCdp, masterSession, targets, startedAt, events }

const CAPTURE = `(function(){
  if (window.__PB_SYNC_ON__) return;
  window.__PB_SYNC_ON__ = true;
  function send(o){ try { window.__pbSync(JSON.stringify(o)); } catch (e) {} }

  /* ---- 元素定位：给「点击 / 输入」的目标元素一个稳定的描述，目标窗口按描述找同一个控件 ---- */
  function elemInfo(el){
    if (!el || el.nodeType !== 1) return null;
    var path = [];
    var n = el;
    for (var i = 0; i < 6 && n && n.nodeType === 1; i++) {
      var tag = n.tagName.toLowerCase();
      var idx = 0;
      if (n.parentElement) {
        var kids = n.parentElement.children;
        for (var k = 0; k < kids.length; k++) { if (kids[k] === n) break; if (kids[k].tagName === n.tagName) idx++; }
      }
      path.unshift(tag + ':' + idx);
      n = n.parentElement;
    }
    var a = {};
    ['id','name','type','placeholder','aria-label','role'].forEach(function(key){
      var v = el.getAttribute && el.getAttribute(key);
      if (v) a[key] = String(v).slice(0, 80);
    });
    return { p: path.join('>'), id: el.id || '', name: el.getAttribute ? (el.getAttribute('name') || '') : '', attrs: a };
  }
  function isTyping(el){
    if (!el) return false;
    var t = (el.tagName || '').toLowerCase();
    return t === 'input' || t === 'textarea' || t === 'select' || !!el.isContentEditable;
  }

  /* ---- 鼠标 ---- */
  var lastMove = 0;
  document.addEventListener('mousemove', function(e){
    var now = Date.now();
    if (now - lastMove < 25) return;
    lastMove = now;
    send({ t:'m', a:'move', x:e.clientX, y:e.clientY });
  }, true);
  document.addEventListener('mousedown', function(e){
    send({ t:'m', a:'down', x:e.clientX, y:e.clientY, b:e.button, c:e.detail || 1, el: elemInfo(e.target) });
  }, true);
  document.addEventListener('mouseup', function(e){
    send({ t:'m', a:'up', x:e.clientX, y:e.clientY, b:e.button, c:e.detail || 1 });
  }, true);
  document.addEventListener('wheel', function(e){
    send({ t:'w', x:e.clientX, y:e.clientY, dx:e.deltaX, dy:e.deltaY });
  }, { capture:true, passive:true });

  /* ---- 键盘：不在输入框里就实时按；在输入框里先攒着，点别处 / 回车 / 失焦时整段发 ---- */
  var buf = '';        // 待发送的一段输入
  var bufTarget = null; // 这段输入的目标元素

  function flush(reason){
    if (!buf) return;
    var info = elemInfo(bufTarget);
    send({ t:'i', v: buf, reason: reason || 'blur', el: info });
    buf = '';
    bufTarget = null;
  }

  document.addEventListener('keydown', function(e){
    var el = e.target;
    if (isTyping(el)) {
      // 输入框里：只处理「退格 / 回车 / 删除」这种边界，文字本身用 input 事件里的值
      var key = e.key;
      if (key === 'Enter') { flush('enter'); }
      else if (key === 'Escape') { buf = ''; bufTarget = null; send({ t:'k', a:'down', key:key, code:e.code, kc:e.keyCode }); }
      else if (key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        // 普通字符：等 input 事件把值送过来（这样输入法组字、粘贴都不会丢字）
        if (!bufTarget || bufTarget !== el) { flush('switch'); bufTarget = el; }
        return;
      } else {
        // 退格 / 方向键 / 组合键：实时发
        send({ t:'k', a:'down', key:key, code:e.code, kc:e.keyCode, mod: { c:e.ctrlKey||e.metaKey, s:e.shiftKey, a:e.altKey } });
        return;
      }
    } else {
      flush('outside');
      send({ t:'k', a:'down', key:e.key, code:e.code, kc:e.keyCode, mod: { c:e.ctrlKey||e.metaKey, s:e.shiftKey, a:e.altKey } });
      return;
    }
    send({ t:'k', a:'down', key:e.key, code:e.code, kc:e.keyCode });
  }, true);

  document.addEventListener('keyup', function(e){
    if (isTyping(e.target) && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
    send({ t:'k', a:'up', key:e.key, code:e.code, kc:e.keyCode });
  }, true);

  // 输入框内容变化：整段记下来（输入法、粘贴、拖入文字都覆盖）
  document.addEventListener('input', function(e){
    var el = e.target;
    if (!isTyping(el)) return;
    if (!bufTarget || bufTarget !== el) { flush('switch'); bufTarget = el; }
    var v = el.isContentEditable ? el.textContent : el.value;
    buf = String(v == null ? '' : v).slice(0, 8000);
  }, true);

  // 焦点离开 / 点击别处：把这一段发出去
  document.addEventListener('focusout', function(e){ if (isTyping(e.target)) flush('blur'); }, true);
  document.addEventListener('mousedown', function(e){ if (!isTyping(e.target)) flush('click'); }, true);
  window.addEventListener('beforeunload', function(){ flush('unload'); });
})();`;

/** 在页面右上角打一个同步标记（整窗边框由 SyncAgent 的覆盖层负责，这里只放角标） */
function badgeScript(role) {
  const color = role === '主控' ? '#4c8dff' : '#2ecc71';
  return `(function(){
  if (document.getElementById('__pb_sync_badge')) return;
  var d = document.createElement('div');
  d.id = '__pb_sync_badge';
  d.textContent = '同步 · ${role}';
  d.style.cssText = 'position:fixed;right:10px;top:10px;z-index:2147483647;background:${color};color:#fff;' +
    'font:12px/1.7 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:1px 9px;border-radius:11px;' +
    'pointer-events:none;box-shadow:0 2px 8px rgba(0,0,0,.35)';
  document.documentElement.appendChild(d);
})();`;
}

const REMOVE_BADGE = `(function(){
  var a = document.getElementById('__pb_sync_badge');
  var b = document.getElementById('__pb_sync_border');
  if (a) a.remove();
  if (b) b.remove();
})();`;

/** 取页面视口尺寸，用于窗口大小不一致时按比例换算坐标 */
async function viewportOf(cdp, sessionId) {
  try {
    const r = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify([innerWidth, innerHeight])', returnByValue: true,
    }, sessionId, 4000);
    const [w, h] = JSON.parse(r.result.value);
    return { w: w || 0, h: h || 0 };
  } catch { return { w: 0, h: 0 }; }
}

/** 挑「真正在看的那个页面」：排除我们自己的指纹页、chrome:// 等 */
function pickPage(targetInfos) {
  const pages = (targetInfos || []).filter((t) => t.type === 'page');
  const real = pages.filter((t) => /^https?:/i.test(t.url) &&
    !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(t.url));
  // 多个网页时取最后一个（新开的标签通常排在后面）
  return real[real.length - 1] || pages[pages.length - 1] || null;
}

/**
 * 新标签刚创建时 URL 还是空的 / about:blank，真正的地址要等它开始导航。
 * 轮询目标信息直到拿到 http(s) 地址；多次导航时取第一跳的目标（不跟重定向链）。
 */
async function waitRealUrl(cdp, targetId, timeoutMs = 4000) {
  const t0 = Date.now();
  let first = '';
  while (Date.now() - t0 < timeoutMs) {
    const r = await cdp.send('Target.getTargetInfo', { targetId }, null, 2000).catch(() => null);
    const u = r && r.targetInfo && r.targetInfo.url;
    if (u && /^https?:/i.test(u)) {
      if (!first) first = u;
      // 站内 302 / 短链跳转很常见：等 250ms 看有没有变，
      // 变了说明第一跳只是中转页，用最终地址；没变就用第一跳。
      await new Promise((res) => setTimeout(res, 250));
      const r2 = await cdp.send('Target.getTargetInfo', { targetId }, null, 2000).catch(() => null);
      const u2 = r2 && r2.targetInfo && r2.targetInfo.url;
      return /^https?:/i.test(u2 || '') ? u2 : first;
    }
    await new Promise((res) => setTimeout(res, 120));
  }
  return '';
}

async function attachPage(wsUrl) {
  const cdp = new CDP(wsUrl);
  await cdp.connect(6000);
  const { targetInfos = [] } = await cdp.send('Target.getTargets');
  const page = pickPage(targetInfos);
  if (!page) { cdp.close(); throw new Error('没有可用的页面'); }
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  return { cdp, sessionId, targetId: page.targetId, url: page.url };
}

function buttonName(b) {
  if (b === 1) return 'middle';
  if (b === 2) return 'right';
  return 'left';
}

/**
 * 按「元素描述」在目标窗口里找同一个控件，返回它的视口坐标。
 * 找到就用元素中心点击，找不到就回落到主控的原始坐标（老行为，不会比原来更差）。
 */
async function locateElement(t, info) {
  if (!info || !info.p) return null;
  const expr = `(function(){
    var info = ${JSON.stringify(info)};
    function byPath(){
      var parts = info.p.split('>');
      var n = document.documentElement;
      for (var i = 0; i < parts.length; i++) {
        var seg = parts[i].split(':');
        var tag = seg[0], idx = parseInt(seg[1], 10) || 0;
        if (!n) return null;
        var kids = n.children ? n.children : [];
        var count = 0, next = null;
        for (var k = 0; k < kids.length; k++) {
          if (kids[k].tagName.toLowerCase() === tag) {
            if (count === idx) { next = kids[k]; break; }
            count++;
          }
        }
        n = next;
      }
      return n;
    }
    function byId(){
      if (!info.id) return null;
      var el = document.getElementById(info.id);
      if (el) return el;
      var all = document.getElementsByName ? document.getElementsByName(info.id) : [];
      return all.length ? all[0] : null;
    }
    function byName(){
      if (!info.name) return null;
      var all = document.getElementsByName(info.name);
      return all.length ? all[0] : null;
    }
    function byAttr(){
      var a = info.attrs || {};
      var keys = ['placeholder','aria-label','role'];
      for (var i = 0; i < keys.length; i++) {
        var v = a[keys[i]];
        if (!v) continue;
        var q = '[' + keys[i] + '="' + v.replace(/"/g, '\\\\"') + '"]';
        try { var el = document.querySelector(q); if (el) return el; } catch (e) {}
      }
      return null;
    }
    var el = byId() || byName() || byAttr() || byPath();
    if (!el || !el.getBoundingClientRect) return null;
    var r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return null;
    return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
  })()`;
  const r = await t.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, t.sessionId, 3000).catch(() => null);
  const v = r && r.result && r.result.value;
  if (!v) return null;
  try { return JSON.parse(v); } catch { return null; }
}

/** 在目标窗口里把一段文字写进指定的输入框（inputs 值，可靠，不受焦点和时序影响） */
async function fillElement(t, info, value) {
  const expr = `(function(){
    var info = ${JSON.stringify(info)};
    function byId(){ return info.id ? document.getElementById(info.id) : null; }
    function byName(){ return info.name && document.getElementsByName ? (document.getElementsByName(info.name)[0] || null) : null; }
    function byAttr(){
      var a = info.attrs || {};
      var k = ['placeholder','aria-label'];
      for (var i = 0; i < k.length; i++) { var v = a[k[i]]; if (v) { try { var e = document.querySelector('[' + k[i] + '="' + v.split('"').join('') + '"]'); if (e) return e; } catch (x) {} } }
      return null;
    }
    var el = byId() || byName() || byAttr() || (document.activeElement && document.activeElement.tagName && /INPUT|TEXTAREA/.test(document.activeElement.tagName) ? document.activeElement : null);
    if (!el) return 'NO_ELEM';
    el.focus();
    var v = ${JSON.stringify(String(value))};
    if (el.isContentEditable) {
      el.textContent = v;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: v, inputType: 'insertText' }));
      return 'OK';
    }
    var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    var setter = Object.getOwnPropertyDescriptor(proto, 'value') && Object.getOwnPropertyDescriptor(proto, 'value').set;
    if (setter) setter.call(el, v); else el.value = v;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'Unidentified' }));
    return 'OK';
  })()`;
  const r = await t.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, t.sessionId, 3000).catch(() => null);
  const res = r && r.result && r.result.value;
  if (res === 'OK' && t.pendingText) t.pendingText.clear();
  return res === 'OK';
}

/** 让输入框真的获焦并清空（同步「点进输入框」这一步） */
async function focusElement(t, info) {
  const expr = `(function(){
    var info = ${JSON.stringify(info)};
    function byId(){ return info.id ? document.getElementById(info.id) : null; }
    function byName(){ return info.name && document.getElementsByName ? (document.getElementsByName(info.name)[0] || null) : null; }
    var el = byId() || byName();
    if (el && el.focus) { el.focus(); if (el.select) el.select(); return 'OK'; }
    return 'NO_ELEM';
  })()`;
  const r = await t.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, t.sessionId, 3000).catch(() => null);
  const res = r && r.result && r.result.value;
  if (res === 'OK' && t.pendingText) t.pendingText.clear();
}

async function dispatchTo(t, ev) {
  // 窗口大小不一致时按比例换算，避免点偏
  const sx = t.scale && t.scale.sx ? t.scale.sx : 1;
  const sy = t.scale && t.scale.sy ? t.scale.sy : 1;
  let x = Math.round(ev.x * sx);
  let y = Math.round(ev.y * sy);

  if (ev.t === 'm') {
    // 点进输入框：先让目标那个框获焦（对应主控点击的落点），再补之前缓存的文字
    if (ev.a === 'down' && ev.el && ev.el.p) {
      const isField = /\b(input|textarea|select):/.test(ev.el.p);
      if (isField) {
        await focusElement(t, ev.el).catch(() => {});
        if (t.pendingText) {
          const k = ev.el.id || ev.el.name || ev.el.p;
          const v = t.pendingText.get(k);
          if (v !== undefined && v !== null) {
            await fillElement(t, ev.el, v).catch(() => {});
            t.pendingText.delete(k);
          }
        }
      }
      const hit = await locateElement(t, ev.el).catch(() => null);
      if (hit) { x = Math.round(hit.x); y = Math.round(hit.y); }
      else warnOnce(t, ev.el);
    }
    const type = ev.a === 'move' ? 'mouseMoved' : ev.a === 'down' ? 'mousePressed' : 'mouseReleased';
    const params = { type, x, y, button: type === 'mouseMoved' ? 'none' : buttonName(ev.b) };
    if (type !== 'mouseMoved') {
      params.clickCount = ev.c || 1;
      params.buttons = type === 'mousePressed' ? 1 : 0;
    }
    await t.cdp.send('Input.dispatchMouseEvent', params, t.sessionId, 4000);
    return;
  }

  if (ev.t === 'w') {
    await t.cdp.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel', x, y, deltaX: ev.dx, deltaY: ev.dy,
    }, t.sessionId, 4000);
    return;
  }

  if (ev.t === 'i') {
    // 一整段输入：直接写进对应控件（主控那边已经松手，不会抢焦点）
    const okFill = await fillElement(t, ev.el, ev.v).catch(() => false);
    if (!okFill && t.pendingText && ev.el) {
      // 目标窗口可能还没画出这个控件：先记下，等下一次点击 / 输入时补
      t.pendingText.set(ev.el.id || ev.el.name || ev.el.p, ev.v);
    }
    return;
  }

  if (ev.t === 'k') {
    const params = {
      type: ev.a === 'down' ? 'keyDown' : 'keyUp',
      key: ev.key,
      code: ev.code,
      windowsVirtualKeyCode: ev.kc || 0,
      nativeVirtualKeyCode: ev.kc || 0,
      modifiers: (ev.mod && (ev.mod.c ? 2 : 0)) | (ev.mod && (ev.mod.a ? 1 : 0)) | (ev.mod && (ev.mod.s ? 8 : 0)) || 0,
    };
    if (ev.a === 'down' && ev.text) {
      params.text = ev.text;
      params.unmodifiedText = ev.text;
    }
    await t.cdp.send('Input.dispatchKeyEvent', params, t.sessionId, 4000);
  }
}

function warnOnce(t, info) {
  if (t._warned) return;
  t._warned = true;
  if (state) state.lastError = `${t.envId}：有元素在目标窗口里没找到，已按坐标点击（${(info && info.p || '').slice(0, 40)}）`;
}

/** 开始同步 */
async function start({ master, targets }) {
  if (state) await stop();
  const run = launcher.running;
  if (!run.has(master)) throw new Error('主控环境没有在运行');

  const targetIds = (targets && targets.length ? targets : [...run.keys()])
    .filter((id) => id !== master && run.has(id));
  if (!targetIds.length) throw new Error('至少需要一个其他运行中的环境作为同步目标');

  const m = await attachPage(run.get(master).wsUrl);
  if (!/^https?:/i.test(m.url || '')) {
    try { m.cdp.close(); } catch {}
    throw new Error('主控环境里还没有打开网页（只有新标签页）：先在它的浏览器里打开要操作的网站，再开同步');
  }
  await m.cdp.send('Runtime.enable', {}, m.sessionId, 8000);
  await m.cdp.send('Runtime.addBinding', { name: '__pbSync' }, m.sessionId);
  await m.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: CAPTURE + badgeScript('主控'),
  }, m.sessionId).catch(() => {});
  await m.cdp.send('Runtime.evaluate', { expression: CAPTURE + badgeScript('主控'), returnByValue: true }, m.sessionId, 8000);
  const masterView = await viewportOf(m.cdp, m.sessionId);

  const list = [];
  for (const id of targetIds) {
    try {
      const a = await attachPage(run.get(id).wsUrl);
      const v = await viewportOf(a.cdp, a.sessionId);
      const scale = (masterView.w && v.w) ? { sx: v.w / masterView.w, sy: v.h / masterView.h } : { sx: 1, sy: 1 };
      await a.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: badgeScript('目标'),
      }, a.sessionId).catch(() => {});
      await a.cdp.send('Runtime.evaluate', { expression: badgeScript('目标'), returnByValue: true }, a.sessionId, 6000).catch(() => {});
      list.push({ envId: id, cdp: a.cdp, sessionId: a.sessionId, scale, pendingText: new Map() });
    } catch { /* 单个目标失败不影响其他 */ }
  }
  if (!list.length) { try { m.cdp.close(); } catch {} throw new Error('目标环境都连不上'); }

  // 启动全窗口同步代理：把工具栏/标签栏/菜单这些浏览器界面的点击也复制过去
  let chromeHeight = 87;
  try {
    const r = await m.cdp.send('Runtime.evaluate', { expression: 'outerHeight - innerHeight', returnByValue: true }, m.sessionId, 3000);
    if (r.result && typeof r.result.value === 'number' && r.result.value > 20) chromeHeight = r.result.value;
  } catch { /* 用默认值 */ }
  const masterPid = run.get(master).child ? run.get(master).child.pid : 0;
  const targetPids = list.map((t) => {
    const s = run.get(t.envId);
    return s && s.child ? s.child.pid : 0;
  }).filter(Boolean);
  const agentProc = startAgent(masterPid, targetPids, chromeHeight);

  state = {
    master, masterCdp: m.cdp, masterSession: m.sessionId, masterTargetId: m.targetId,
    targets: list, startedAt: Date.now(), events: 0, agent: !!agentProc, chromeHeight,
    tabsKnown: new Set(),
  };

  /* ---------- 浏览器行为同步（地址栏跳转 / 新标签） ---------- */
  // 页面内的鼠标键盘走上面那套；地址栏输入、点链接跳转、开新标签
  // 这些属于浏览器 UI，没法用 Input.dispatch 复制，只能「行为级」照做一遍。
  const isHttp = (u) => /^https?:/i.test(u || '');

  // 目标窗口的当前 URL，用来避免重复跳转
  for (const t of list) {
    t.url = '';
    t.cdp.send('Page.enable', {}, t.sessionId).catch(() => {});
  }

  await m.cdp.send('Page.enable', {}, m.sessionId).catch(() => {});
  m.cdp.on('Page.frameNavigated', async (p, sid) => {
    if (!state) return;
    if (!p.frame || p.frame.parentId) return;      // 只跟主框架
    const url = p.frame.url;
    if (!isHttp(url)) return;                      // chrome:// 之类不跟

    if (sid === state.masterSession) {
      // 主控当前这个标签的地址变了：目标窗口里「正在看的那个标签」跟着跳。
      // 注意只跳主控那个标签，不能把目标窗口的每一个标签都拽过来。
      state.navSynced = (state.navSynced || 0);
      for (const t of state.targets) {
        if (t.url === url) continue;               // 已经在了就不重复跳
        t.url = url;
        state.navSynced++;
        t.cdp.send('Page.navigate', { url }, t.sessionId, 15000).catch(() => {});
      }
      return;
    }

    // 这是「目标窗口里的某个标签」跳转完成的回报：只用来记下它当前在哪，
    // 避免主控下次跳转时把它拽回来（旧实现把这当同步信号，导致来回跳、空白页）。
    for (const t of state.targets) {
      if (sid === t.sessionId) t.url = url;
    }
  });

  // 主控开新标签 -> 目标也开一个，并且**开在同一个地址**。
  // 旧实现只 createTarget('about:blank')，主控点了带 window.open / target=_blank 的链接，
  // 目标窗口就只剩一张空白页 —— 这是「同步后出现空白页」的直接原因。
  await m.cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
  m.cdp.on('Target.targetCreated', async (p) => {
    if (!state) return;
    const info = p.targetInfo;
    if (!info || info.type !== 'page') return;
    if (state.tabsKnown.has(info.targetId)) return;
    state.tabsKnown.add(info.targetId);
    if (info.targetId === state.masterTargetId) return;

    const url = await waitRealUrl(m.cdp, info.targetId, 4000);
    if (!url) return;
    state.tabsSynced = (state.tabsSynced || 0) + 1;
    for (const t of state.targets) {
      // 用同一个地址开标签（不要先开 about:blank 再导航，那样会留下空白页）
      t.cdp.send('Target.createTarget', { url }).catch(() => {});
    }
  });

  /** 记下开启同步时主控窗口里已有的标签，避免把它们当成「新开」 */
  try {
    const now = await m.cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    state.tabsKnown = new Set(now.targetInfos.filter((t) => t.type === 'page').map((t) => t.targetId));
  } catch { state.tabsKnown = new Set(); }

  // 目标窗口：记录它是否正被模态弹窗挡住
  for (const t of list) {
    t.dialogOpen = false;
    t.cdp.on('Page.javascriptDialogOpening', (p, sid) => {
      if (sid === t.sessionId) t.dialogOpen = true;
    });
    t.cdp.on('Page.javascriptDialogClosed', (p, sid) => {
      if (sid === t.sessionId) t.dialogOpen = false;
    });
  }

  /* ---------- 模态弹窗同步 ---------- */
  // alert / confirm / prompt / beforeunload 是浏览器进程画的模态框，不在 DOM 里，
  // 鼠标事件点不到。这里改成「同步用户的选择」：主控点了确定/取消，目标做同样的事。
  m.cdp.on('Page.javascriptDialogOpening', () => { state.masterDialog = true; });
  m.cdp.on('Page.javascriptDialogClosed', (p) => {
    state.masterDialog = false;
    if (!state) return;
    const accept = !!p.result;
    const promptText = p.userInput || '';
    for (const t of state.targets) {
      if (!t.dialogOpen) continue;
      const close = () => t.cdp.send('Page.handleJavaScriptDialog', { accept, promptText }, t.sessionId, 5000)
        .then(() => {
          t.dialogOpen = false;
          state.dialogsSynced = (state.dialogsSynced || 0) + 1;
        })
        .catch(() => {});
      close();
      setTimeout(close, 500); // 目标可能比主控晚几百毫秒才弹出
    }
  });

  m.cdp.on('Runtime.bindingCalled', (p, sid) => {
    if (!state || p.name !== '__pbSync' || sid !== state.masterSession) return;
    let ev;
    try { ev = JSON.parse(p.payload); } catch { return; }
    state.events++;
    for (const t of state.targets) {
      dispatchTo(t, ev).catch((e) => { state.lastError = t.envId + ': ' + e.message; });
    }
  });

  return status();
}

/** 强制关掉所有窗口上挂着的模态弹窗（同步失灵时的兜底） */
async function dismissDialogs() {
  if (!state) return { closed: 0 };
  let closed = 0;
  const close = async (cdp, sid) => {
    try {
      await cdp.send('Page.handleJavaScriptDialog', { accept: false }, sid, 4000);
      closed++;
    } catch { /* 没有弹窗时会报错，忽略 */ }
  };
  await close(state.masterCdp, state.masterSession);
  for (const t of state.targets) {
    if (t.dialogOpen) await close(t.cdp, t.sessionId);
    t.dialogOpen = false;
  }
  state.masterDialog = false;
  return { closed };
}

async function stop() {
  if (!state) return { on: false };
  stopAgent();
  // 先把所有窗口上的同步边框去掉
  try {
    await state.masterCdp.send('Runtime.evaluate', { expression: REMOVE_BADGE, returnByValue: true }, state.masterSession, 3000).catch(() => {});
  } catch {}
  for (const t of state.targets) {
    try {
      await t.cdp.send('Runtime.evaluate', { expression: REMOVE_BADGE, returnByValue: true }, t.sessionId, 3000).catch(() => {});
    } catch {}
  }
  try { state.masterCdp.close(); } catch {}
  for (const t of state.targets) { try { t.cdp.close(); } catch {} }
  state = null;
  return { on: false };
}

function status() {
  if (!state) return { on: false };

  // 自愈：主控或目标窗口被关掉了，同步就失效了，直接清掉
  const run = launcher.running;
  const alive = state.targets.filter((t) => run.has(t.envId));
  if (!run.has(state.master) || !alive.length) {
    stop().catch(() => {});
    return { on: false };
  }
  if (alive.length !== state.targets.length) {
    for (const t of state.targets) {
      if (!run.has(t.envId)) { try { t.cdp.close(); } catch {} }
    }
    state.targets = alive;
  }

  return {
    on: true,
    master: state.master,
    targets: state.targets.map((t) => t.envId),
    started_at: state.startedAt,
    events: state.events,
    last_error: state.lastError || '',
    targets_connected: state.targets.length,
    nav_synced: state.navSynced || 0,
    tabs_synced: state.tabsSynced || 0,
    dialogs_synced: state.dialogsSynced || 0,
    dialog_open: !!(state.masterDialog || state.targets.some((t) => t.dialogOpen)),
    whole_window: !!state.agent,
  };
}

module.exports = { start, stop, status, dismissDialogs };

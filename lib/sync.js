'use strict';
/**
 * 同步操作（同步器）
 *
 * 单一输入源：
 * - 指针：SyncAgent.exe 装全局鼠标钩子，把主控窗口里的真实鼠标动作按「视口坐标」报上来，
 *   这里原样用 CDP 打到各目标窗口的页面上。不做元素查找、不做坐标缩放。
 * - 文字：页面侧实时上报输入框的当前值和光标位置（输入法组字过程中也报），
 *   目标端写入同样的值并复位光标，所以中文输入法、粘贴都是逐字跟随的。
 * - 浏览器界面（工具栏/标签栏）：仍然是窗口消息，只能复制点击，不能复制地址栏打字；
 *   地址栏跳转通过 Page.frameNavigated 做行为级同步。
 *
 * 坐标能直接复用的前提是各窗口视口大小一致：开同步时会把目标窗口的客户区
 * 对齐到主控（ALIGN），对不齐时再按比例换算兜底。
 */
const { CDP } = require('./cdp');
const launcher = require('./launcher');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { DATA_DIR } = require('./db');

/** @type {import('child_process').ChildProcess | null} */
let agent = null;
let state = null;

function agentPath() {
  const cands = [
    path.join(__dirname, '..', 'SyncAgent.exe'),
    path.join(__dirname, '..', 'build', 'SyncAgent.exe'),
  ];
  for (const p of cands) if (fs.existsSync(p)) return p;
  return null;
}

/**
 * 启动同步代理，并把它的标准输出接进来。
 * onEvent 收到鼠标/尺寸事件；onExit 在代理退出时回调（主控窗口被关掉等）。
 */
function startAgent(masterPid, targetPids, chromeHeight, onEvent, onExit) {
  const exe = agentPath();
  if (!exe || !masterPid || !targetPids.length) return null;
  try {
    const conf = path.join(DATA_DIR, 'sync-agent.conf');
    fs.writeFileSync(conf,
      'master=' + masterPid + '\n' +
      'targets=' + targetPids.join(',') + '\n' +
      'chrome=' + Math.round(chromeHeight || 87) + '\n', 'utf8');

    // stdout 走管道：代理的每一次真实鼠标动作都要立刻到达，不能像老版本那样只能单向 PostMessage
    const p = spawn(exe, [conf], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });

    let buf = '';
    p.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line); } catch { continue; }
        try { onEvent(ev); } catch { /* 单个事件出错不影响后续 */ }
      }
    });
    p.on('exit', () => {
      if (agent === p) agent = null;
      try { onExit(); } catch {}
    });
    p.on('error', () => {});
    agent = p;
    return p;
  } catch { return null; }
}

/** 给代理下发命令（ALIGN / RECT / CHROME <像素> / RELOAD / QUIT） */
function agentCmd(line) {
  if (!agent || !agent.stdin || agent.stdin.destroyed) return false;
  try { agent.stdin.write(line + '\n'); return true; } catch { return false; }
}

function stopAgent() {
  if (!agent) return;
  agentCmd('QUIT');
  const p = agent;
  agent = null;
  // 给它一点时间自己退；没退就强杀
  setTimeout(() => {
    try { spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }, 600);
  try { fs.unlinkSync(path.join(DATA_DIR, 'sync-agent.conf')); } catch {}
}

/**
 * 页面侧脚本：只负责「文字」。
 * 鼠标不再从这里上报（会跟原生钩子重复），所以整段没有鼠标监听。
 */
const CAPTURE = `(function(){
  if (window.__PB_SYNC_ON__) return;
  window.__PB_SYNC_ON__ = true;
  function send(o){ try { window.__pbSync(JSON.stringify(o)); } catch (e) {} }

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
    return t === 'input' || t === 'textarea' || !!el.isContentEditable;
  }
  function valueOf(el){
    return el.isContentEditable ? el.textContent : el.value;
  }
  function caretOf(el){
    try {
      if (el.isContentEditable) {
        var s = window.getSelection();
        if (!s || !s.rangeCount) return { s: 0, e: 0 };
        var r = s.getRangeAt(0);
        var pre = r.cloneRange();
        pre.selectNodeContents(el);
        pre.setEnd(r.startContainer, r.startOffset);
        var st = pre.toString().length;
        return { s: st, e: st + r.toString().length };
      }
      return {
        s: el.selectionStart == null ? 0 : el.selectionStart,
        e: el.selectionEnd == null ? 0 : el.selectionEnd,
      };
    } catch (e) { return { s: 0, e: 0 }; }
  }

  /* ---- 文字：立即上报当前值和光标（不再攒到失焦）---- */
  var last = '';
  var lastEl = null;
  var timer = 0;
  var composing = false;

  function push(reason){
    timer = 0;
    var el = document.activeElement;
    if (!isTyping(el)) return;
    var v = valueOf(el);
    v = v == null ? '' : String(v).slice(0, 8000);
    var c = caretOf(el);
    var key = (el === lastEl ? '' : elemInfo(el).p) + '|' + v + '|' + c.s + '|' + c.e;
    if (key === last) return;
    last = key;
    lastEl = el;
    send({ t:'t', v: v, cs: c.s, ce: c.e, comp: composing, reason: reason || 'input', el: elemInfo(el) });
  }
  function schedule(){
    if (timer) return;
    // 逐字跟随：16ms 一次，既跟手又不会把 CDP 打满
    timer = setTimeout(push, 16);
  }

  document.addEventListener('input', function(e){
    if (!isTyping(e.target)) return;
    schedule();
  }, true);

  // 输入法组字：compositionupdate 期间也要让目标窗口看到候选中的文字
  document.addEventListener('compositionstart', function(e){
    composing = true;
    last = '';           // 组字开始后强制上报一次，别被去重挡掉
    schedule();
  }, true);
  document.addEventListener('compositionupdate', function(){
    last = '';
    schedule();
  }, true);
  document.addEventListener('compositionend', function(e){
    composing = false;
    last = '';
    schedule();
    setTimeout(push, 0);
  }, true);

  // 光标挪动（点选、方向键）：目标窗口的光标也要跟着动，否则接着打字会插错位置
  document.addEventListener('keyup', function(e){
    if (!isTyping(e.target)) return;
    var k = e.key;
    if (k === 'ArrowLeft' || k === 'ArrowRight' || k === 'ArrowUp' || k === 'ArrowDown' ||
        k === 'Home' || k === 'End') { last = ''; schedule(); }
  }, true);
  document.addEventListener('mouseup', function(){ if (isTyping(document.activeElement)) { last = ''; schedule(); } }, true);
  document.addEventListener('select', function(){ last = ''; schedule(); }, true);
  document.addEventListener('focusin', function(e){ if (isTyping(e.target)) { last = ''; schedule(); } }, true);

  /* ---- 非文字按键：实时发（退格、回车、Tab、组合键）---- */
  document.addEventListener('keydown', function(e){
    var el = e.target;
    if (isTyping(el)) {
      var k = e.key;
      if (k === 'Enter' || k === 'Tab' || k === 'Escape' || k === 'Backspace' || k === 'Delete') {
        // 回车/退格这类会改内容：先让目标窗口把当前文字收下，再按真实按键
        last = ''; push('prekey');
        send({ t:'k', a:'down', key:k, code:e.code, kc:e.keyCode, mod:{ c:e.ctrlKey||e.metaKey, s:e.shiftKey, a:e.altKey } });
        return;
      }
      if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return; // 普通字符由值同步负责
      if (composing) return;                                              // 组字过程不抢键
      send({ t:'k', a:'down', key:k, code:e.code, kc:e.keyCode, mod:{ c:e.ctrlKey||e.metaKey, s:e.shiftKey, a:e.altKey } });
      return;
    }
    send({ t:'k', a:'down', key:e.key, code:e.code, kc:e.keyCode, mod:{ c:e.ctrlKey||e.metaKey, s:e.shiftKey, a:e.altKey } });
  }, true);

  document.addEventListener('keyup', function(e){
    if (isTyping(e.target)) {
      var k = e.key;
      if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) return;
      if (composing) return;
    }
    send({ t:'k', a:'up', key:e.key, code:e.code, kc:e.keyCode, mod:{ c:e.ctrlKey||e.metaKey, s:e.shiftKey, a:e.altKey } });
  }, true);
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

/** 取页面视口尺寸；与代理报的客户区高度相减就是浏览器界面占的高度 */
async function viewportOf(cdp, sessionId) {
  try {
    const r = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify([innerWidth, innerHeight, devicePixelRatio])', returnByValue: true,
    }, sessionId, 4000);
    const [w, h, dpr] = JSON.parse(r.result.value);
    return { w: w || 0, h: h || 0, dpr: dpr || 1 };
  } catch { return { w: 0, h: 0, dpr: 1 }; }
}

/** 挑「真正在看的那个页面」：排除我们自己的指纹页、chrome:// 等 */
function pickPage(targetInfos) {
  const pages = (targetInfos || []).filter((t) => t.type === 'page');
  const real = pages.filter((t) => /^https?:/i.test(t.url) &&
    !/^https?:\/\/(127\.0\.0\.1|localhost)[:/]/i.test(t.url));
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
 * 把主控输入框的当前值写进目标窗口对应的输入框，并把光标复位到同一位置。
 * 这是「逐字跟随」的落点：不做元素查找时用当前焦点，找不到就按描述找。
 */
async function setFieldValue(t, info, value, cs, ce) {
  const expr = `(function(){
    var info = ${JSON.stringify(info || null)};
    var el = null;
    if (info) {
      if (info.id) el = document.getElementById(info.id);
      if (!el && info.name && document.getElementsByName) el = document.getElementsByName(info.name)[0] || null;
      if (!el && info.attrs) {
        var keys = ['placeholder','aria-label'];
        for (var i = 0; i < keys.length && !el; i++) {
          var v = info.attrs[keys[i]];
          if (!v) continue;
          try { el = document.querySelector('[' + keys[i] + '="' + v.split('"').join('') + '"]'); } catch (x) {}
        }
      }
    }
    if (!el) el = document.activeElement;
    if (!el || !el.tagName) return 'NO_ELEM';
    var t = el.tagName.toLowerCase();
    if (t !== 'input' && t !== 'textarea' && !el.isContentEditable) return 'NO_ELEM';

    var v = ${JSON.stringify(String(value))};
    var cur = el.isContentEditable ? (el.textContent || '') : (el.value || '');
    if (cur !== v) {
      el.focus();
      if (el.isContentEditable) {
        el.textContent = v;
        el.dispatchEvent(new InputEvent('input', { bubbles: true, data: v, inputType: 'insertText' }));
      } else {
        var proto = t === 'textarea' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        var d = Object.getOwnPropertyDescriptor(proto, 'value');
        if (d && d.set) d.set.call(el, v); else el.value = v;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    // 光标复位：不停打字时插入点必须跟主控一致，否则会在错误位置插入
    var cs = ${Number(cs) || 0}, ce = ${Number(ce) || 0};
    try {
      if (el.isContentEditable) {
        var node = el, off = cs;
        if (el.firstChild) { node = el.firstChild; off = Math.min(cs, node.textContent.length); }
        var rg = document.createRange();
        rg.setStart(node, off);
        rg.setEnd(node, off);
        var sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(rg);
      } else {
        var len = el.value.length;
        el.setSelectionRange(Math.min(cs, len), Math.min(Math.max(ce, cs), len));
      }
    } catch (e) {}
    return 'OK';
  })()`;
  const r = await t.cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, t.sessionId, 3000).catch(() => null);
  return !!(r && r.result && r.result.value === 'OK');
}

/** 把一条事件打到某个目标窗口 */
async function dispatchTo(t, ev) {
  const sx = t.scale && t.scale.sx ? t.scale.sx : 1;
  const sy = t.scale && t.scale.sy ? t.scale.sy : 1;
  const x = Math.round(ev.x * sx);
  const y = Math.round(ev.y * sy);

  if (ev.t === 'm') {
    if (ev.a === 'wheel') {
      // 滚轮是像素增量，跟窗口尺寸无关：按比例缩放反而会放大/缩小滚动量，原样转发
      await t.cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel', x, y, deltaX: ev.dx || 0, deltaY: ev.dy || 0,
      }, t.sessionId, 4000);
      return;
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

  if (ev.t === 't') {
    await setFieldValue(t, ev.el, ev.v, ev.cs, ev.ce);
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

/**
 * 一条事件同时发往所有目标（并行）。
 * 老实现是串行 await，6 个窗口时每个事件要排队 6 次往返，这就是拖影的来源。
 */
function fanout(ev) {
  if (!state) return;
  state.events++;
  for (const t of state.targets) {
    dispatchTo(t, ev).catch((e) => {
      if (state) state.lastError = t.envId + ': ' + e.message;
    });
  }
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
  await m.cdp.send('Runtime.enable', {}, m.sessionId, 8000);
  await m.cdp.send('Runtime.addBinding', { name: '__pbSync' }, m.sessionId);
  await m.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source: CAPTURE + badgeScript('主控'),
  }, m.sessionId).catch(() => {});

  const list = [];
  for (const id of targetIds) {
    try {
      const a = await attachPage(run.get(id).wsUrl);
      await a.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
        source: badgeScript('目标'),
      }, a.sessionId).catch(() => {});
      await a.cdp.send('Runtime.evaluate', { expression: badgeScript('目标'), returnByValue: true }, a.sessionId, 6000).catch(() => {});
      list.push({ envId: id, cdp: a.cdp, sessionId: a.sessionId, scale: { sx: 1, sy: 1 }, dialogOpen: false });
    } catch { /* 单个目标失败不影响其他 */ }
  }
  if (!list.length) { try { m.cdp.close(); } catch {} throw new Error('目标环境都连不上'); }

  const masterPid = run.get(master).child ? run.get(master).child.pid : 0;
  const targetPids = list.map((t) => {
    const s = run.get(t.envId);
    return s && s.child ? s.child.pid : 0;
  }).filter(Boolean);

  state = {
    master, masterCdp: m.cdp, masterSession: m.sessionId, masterTargetId: m.targetId,
    targets: list, startedAt: Date.now(), events: 0, agent: false, chromeHeight: 87,
    masterView: null, tabsKnown: new Set(), alignRound: 0,
  };

  // 代理：鼠标唯一输入源。先 Start 再对齐窗口，对齐后重新量尺寸。
  const proc = startAgent(masterPid, targetPids, 87, (ev) => onAgentEvent(ev), () => {
    // 主控窗口关掉了，同步就没意义了
    if (state) { stop().catch(() => {}); }
  });
  state.agent = !!proc;

  if (!proc) {
    // 没有代理就只能退回页面侧，至少把提示说清楚
    state.lastError = '同步代理没有启动（SyncAgent.exe 缺失或被拦截），鼠标同步不可用';
  } else {
    // 等代理报到第一帧主控客户区，再把目标窗口对齐过去
    const t0 = Date.now();
    while (Date.now() - t0 < 2500 && !state.clientRect) {
      await new Promise((res) => setTimeout(res, 60));
    }
    if (state.clientRect) {
      agentCmd('ALIGN');
      await new Promise((res) => setTimeout(res, 320));
      const v = await viewportOf(m.cdp, m.sessionId);
      if (v.w && v.h) {
        const chrome = Math.max(0, state.clientRect.h - v.h);
        if (chrome > 0) { state.chromeHeight = chrome; agentCmd('CHROME ' + chrome); }
      }
    }
  }

  // 对齐之后再量各目标的视口，只有实在对不齐时才按比例换算
  const mv = await viewportOf(m.cdp, m.sessionId);
  state.masterView = mv;
  for (const t of list) {
    const v = await viewportOf(t.cdp, t.sessionId).catch(() => ({ w: 0, h: 0 }));
    t.scale = (mv.w && v.w && mv.h && v.h)
      ? { sx: v.w / mv.w, sy: v.h / mv.h }
      : { sx: 1, sy: 1 };
  }

  await m.cdp.send('Runtime.evaluate', { expression: CAPTURE + badgeScript('主控'), returnByValue: true }, m.sessionId, 8000).catch(() => {});

  /* ---------- 浏览器行为同步（地址栏跳转 / 新标签 / 弹窗） ---------- */
  const isHttp = (u) => /^https?:/i.test(u || '');

  for (const t of list) {
    t.url = '';
    t.cdp.send('Page.enable', {}, t.sessionId).catch(() => {});
  }

  await m.cdp.send('Page.enable', {}, m.sessionId).catch(() => {});
  m.cdp.on('Page.frameNavigated', async (p, sid) => {
    if (!state) return;
    if (!p.frame || p.frame.parentId) return;
    const url = p.frame.url;
    if (!isHttp(url)) return;

    if (sid === state.masterSession) {
      for (const t of state.targets) {
        if (t.url === url) continue;
        t.url = url;
        state.navSynced = (state.navSynced || 0) + 1;
        t.cdp.send('Page.navigate', { url }, t.sessionId, 15000).catch(() => {});
      }
      return;
    }

    // 目标窗口自己的跳转：只记下它现在在哪，避免主控下次跳转时把它拽回来
    for (const t of state.targets) if (sid === t.sessionId) t.url = url;
  });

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
      t.cdp.send('Target.createTarget', { url }).catch(() => {});
    }
  });

  try {
    const now = await m.cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    state.tabsKnown = new Set(now.targetInfos.filter((t) => t.type === 'page').map((t) => t.targetId));
  } catch { state.tabsKnown = new Set(); }

  for (const t of list) {
    t.dialogOpen = false;
    t.cdp.on('Page.javascriptDialogOpening', (p, sid) => { if (sid === t.sessionId) t.dialogOpen = true; });
    t.cdp.on('Page.javascriptDialogClosed', (p, sid) => { if (sid === t.sessionId) t.dialogOpen = false; });
  }

  m.cdp.on('Page.javascriptDialogOpening', () => { if (state) state.masterDialog = true; });
  m.cdp.on('Page.javascriptDialogClosed', (p) => {
    if (!state) return;
    state.masterDialog = false;
    const accept = !!p.result;
    const promptText = p.userInput || '';
    for (const t of state.targets) {
      if (!t.dialogOpen) continue;
      const close = () => t.cdp.send('Page.handleJavaScriptDialog', { accept, promptText }, t.sessionId, 5000)
        .then(() => { t.dialogOpen = false; state.dialogsSynced = (state.dialogsSynced || 0) + 1; })
        .catch(() => {});
      close();
      setTimeout(close, 500);
    }
  });

  m.cdp.on('Runtime.bindingCalled', (p, sid) => {
    if (!state || p.name !== '__pbSync' || sid !== state.masterSession) return;
    let ev;
    try { ev = JSON.parse(p.payload); } catch { return; }
    fanout(ev);
  });

  return status();
}

/** 代理报上来的事件：主控尺寸、鼠标动作 */
function onAgentEvent(ev) {
  if (!state) return;
  if (ev.t === 'rect') {
    // 代理报的是主控客户区（含浏览器界面），换成视口高度时它就是界面占的那一条
    state.clientRect = { w: ev.w, h: ev.h };
    if (!state.masterView) state.masterView = { w: ev.w, h: ev.h };
    return;
  }
  if (ev.t === 'err') { state.lastError = String(ev.msg || ''); return; }
  if (ev.t === 'bye') { stop().catch(() => {}); return; }
  if (ev.t !== 'm') return;

  // 鼠标移动再合并一次：代理已限制到 80Hz，这里保证 CDP 不会被打满
  if (ev.a === 'move') {
    if (ev.x < 0 || ev.y < 0) return;
    const now = Date.now();
    if (state.lastMoveAt && now - state.lastMoveAt < 12) return;
    state.lastMoveAt = now;
  }
  // 指针落在浏览器界面那一条时，由代理自己发窗口消息，这里不再重复
  if (ev.a === 'chrome') return;
  state.mouseEvents = (state.mouseEvents || 0) + 1;
  fanout(ev);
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
  const s = state;
  state = null;
  stopAgent();
  try {
    await s.masterCdp.send('Runtime.evaluate', { expression: REMOVE_BADGE, returnByValue: true }, s.masterSession, 3000).catch(() => {});
  } catch {}
  for (const t of s.targets) {
    try {
      await t.cdp.send('Runtime.evaluate', { expression: REMOVE_BADGE, returnByValue: true }, t.sessionId, 3000).catch(() => {});
    } catch {}
  }
  try { s.masterCdp.close(); } catch {}
  for (const t of s.targets) { try { t.cdp.close(); } catch {} }
  return { on: false };
}

function status() {
  if (!state) return { on: false };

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
    mouse_events: state.mouseEvents || 0,
    chrome_height: state.chromeHeight,
  };
}

module.exports = { start, stop, status, dismissDialogs };

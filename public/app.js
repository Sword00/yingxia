'use strict';

/* ============ 基础工具 ============ */
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
));

const state = { tab: 'envs', envs: [], proxies: [], status: null, meta: null, settings: {}, audit: [], selected: new Set(), pxSel: new Set(), extractHasKey: false, extractError: '', apps: [], exts: [], users: [], me: null, sync: { on: false }, translated: new Set(), updateInfo: null };

let TOKEN = localStorage.getItem('pb_token') || '';

async function api(path, opts = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (TOKEN) headers['X-Token'] = TOKEN;
  const res = await fetch(path, {
    headers,
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status === 401) {
    showLogin();
    throw new Error('请先登录');
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.ok === false) throw new Error(j.error || ('请求失败 ' + res.status));
  return j.data;
}

/* ============ 无边框窗口：按钮 / 拖动 / 缩放 ============ */
const IN_APP = !!(window.chrome && window.chrome.webview && window.chrome.webview.postMessage);
const post = (msg) => { try { window.chrome.webview.postMessage(msg); } catch {} };
if (IN_APP) {
  const box = document.getElementById('winbtns');
  if (box) box.style.display = 'flex';
  document.addEventListener('click', (e) => {
    const b = e.target && e.target.closest ? e.target.closest('[data-win]') : null;
    if (!b) return;
    e.preventDefault();
    e.stopPropagation();
    post('win-' + b.dataset.win);
  }, true);

  // WebView2 是独立子窗口，宿主收不到鼠标命中测试，所以由这边判断「按在标题栏/边框上」再通知宿主
  const EDGE = 5;
  const TITLE_H = 58;
  const noDrag = (el) => !!(el && el.closest && el.closest('button, a, input, textarea, select, .no-drag'));
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest && e.target.closest('#winbtns')) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    const x = e.clientX;
    const y = e.clientY;
    let dir = '';
    if (y <= EDGE && x <= EDGE) dir = 'resize-topleft';
    else if (y <= EDGE && x >= w - EDGE) dir = 'resize-topright';
    else if (y >= h - EDGE && x <= EDGE) dir = 'resize-bottomleft';
    else if (y >= h - EDGE && x >= w - EDGE) dir = 'resize-bottomright';
    else if (x <= EDGE) dir = 'resize-left';
    else if (x >= w - EDGE) dir = 'resize-right';
    else if (y <= EDGE) dir = 'resize-top';
    else if (y >= h - EDGE) dir = 'resize-bottom';
    else if (y < TITLE_H && !noDrag(e.target)) dir = 'drag';
    if (!dir) return;
    e.preventDefault();
    document.body.style.userSelect = 'none';
    setTimeout(() => { document.body.style.userSelect = ''; }, 400);
    post(dir);
  }, true);

  // 双击顶部 = 最大化 / 还原
  document.addEventListener('dblclick', (e) => {
    if (e.clientY < TITLE_H && !noDrag(e.target)) post('win-max');
  }, true);
}

/* ============ 登录 ============ */
function showLogin(msg) {
  const root = document.getElementById('modal-root');
  if (root.dataset.login === '1') return;
  root.dataset.login = '1';
  root.innerHTML = `
    <div class="mask">
      <div class="modal" style="width:380px">
        <header>登录 · 影匣</header>
        <div class="body">
          <div class="field">
            <label>用户名</label>
            <input id="lg-user" placeholder="平台账号或本机账号" autocomplete="username" />
          </div>
          <div class="field" style="margin-top:14px">
            <label>密码</label>
            <input id="lg-pass" type="password" autocomplete="current-password" />
          </div>
          <div class="hint" id="lg-hint" style="margin-top:12px">${esc(msg || '可以用本机账号登录，也可以直接用平台（survey-hub）账号登录')}</div>
        </div>
        <footer>
          <button class="btn primary" id="lg-go">登录</button>
        </footer>
      </div>
    </div>`;
  const go = () => doLogin();
  document.getElementById('lg-go').onclick = go;
  document.getElementById('lg-pass').onkeydown = (e) => { if (e.key === 'Enter') go(); };
  setTimeout(() => { try { document.getElementById('lg-pass').focus(); } catch (e) {} }, 100);
}

async function doLogin() {
  const username = document.getElementById('lg-user').value.trim();
  const password = document.getElementById('lg-pass').value;
  try {
    const r = await api('/api/auth/login', { method: 'POST', body: { username, password } });
    TOKEN = r.token;
    state.me = { ...r.user, survey: r.source === 'survey' };
    localStorage.setItem('pb_token', TOKEN);
    const root = document.getElementById('modal-root');
    root.innerHTML = '';
    root.dataset.login = '';
    await bootAfterLogin();
  } catch (e) {
    toast(e.message, true);
  }
}

function logout() {
  api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  TOKEN = '';
  state.me = null;
  localStorage.removeItem('pb_token');
  showLogin('已退出登录');
}

/** 平台开户失败时，把平台给的原因归纳成一句人话（同一原因只提一次） */
function failureReason(batch) {
  const errs = (batch && batch.errors) || [];
  if (!errs.length) return '';
  const seen = [];
  for (const e of errs) {
    const r = String(e.reason || '').trim();
    if (r && !seen.includes(r)) seen.push(r);
  }
  if (!seen.length) return '';
  const head = seen.slice(0, 2).join('；');
  return seen.length > 2 ? `${head} 等 ${seen.length} 种原因` : head;
}

let toastTimer = null;
function toast(msg, isErr) {
  const el = $('#toast');
  el.textContent = msg;
  el.className = isErr ? 'show err' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = ''; }, 2600);
}

/** 读本地文件为 base64（上传插件用） */
function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result || '').split(',')[1] || '');
    r.onerror = () => reject(new Error('读取文件失败'));
    r.readAsDataURL(file);
  });
}

function fmtTime(ts) {  if (!ts) return '—';
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/* ============ 数据加载 ============ */
async function loadAll() {
  const [status, envs, proxies, meta, settings, sync, appList, extList, exStatus] = await Promise.all([
    api('/api/status'), api('/api/envs'), api('/api/proxies'), api('/api/meta'), api('/api/settings'),
    api('/api/sync/status').catch(() => ({ on: false })),
    api('/api/apps').catch(() => []),
    api('/api/extensions').catch(() => []),
    api('/api/proxies/extract/status').catch(() => ({ hasKey: false })),
  ]);
  state.extractHasKey = !!(exStatus && exStatus.hasKey);
  state.status = status;
  state.envs = envs;
  state.proxies = proxies;
  if (state.pxSel) {
    const alive = new Set(proxies.map((x) => x.id));
    for (const id of [...state.pxSel]) if (!alive.has(id)) state.pxSel.delete(id);
  }
  state.meta = meta;
  state.settings = settings;
  state.sync = sync;
  state.apps = appList;
  state.exts = extList;
  if (state.me && state.me.role === 'admin') {
    state.users = await api('/api/users').catch(() => []);
  }

  $('#ver').textContent = 'v' + status.version;
  $('#cnt-env').textContent = envs.length;
  $('#cnt-proxy').textContent = proxies.length;
  const cntLive = document.getElementById('cnt-live');
  if (cntLive) cntLive.textContent = status.running.length;
  const cntExt = document.getElementById('cnt-ext');
  if (cntExt) cntExt.textContent = extList.filter((x) => x.enabled).length;

  const svc = $('#svc');
  const running = status.running.length;
  svc.className = 'pill run';
  svc.innerHTML = `<span class="dot"></span>服务正常${running ? ' · ' + running + ' 个运行中' : ''}`;
}

/** 探测运行中环境有没有译文（决定按钮显示「译中文」还是「还原原文」） */
let trProbeBusy = false;
async function refreshTranslateState() {
  if (trProbeBusy) return;
  const running = state.envs.filter((e) => e.running);
  if (!running.length) {
    if (state.translated.size) { state.translated.clear(); render(); }
    return;
  }
  trProbeBusy = true;
  try {
    const results = await Promise.all(running.map((e) =>
      api(`/api/envs/${e.id}/translate/status`)
        .then((r) => ({ id: e.id, on: !!(r && r.translated) }))
        .catch(() => null)));
    let changed = false;
    for (const r of results) {
      if (!r) continue;
      const had = state.translated.has(r.id);
      if (r.on && !had) { state.translated.add(r.id); changed = true; }
      if (!r.on && had) { state.translated.delete(r.id); changed = true; }
    }
    if (changed) render();
  } finally {
    trProbeBusy = false;
  }
}

/** 检查版本服务器有没有新版本，并更新顶部角标 */
async function checkUpdate(force) {
  try {
    const r = await api('/api/update/check' + (force ? '?force=1' : ''));
    state.updateInfo = r;
  } catch (e) {
    state.updateInfo = { ok: false, error: e.message };
  }
  const badge = document.getElementById('up-badge');
  if (badge) {
    const has = state.updateInfo && state.updateInfo.ok && state.updateInfo.hasUpdate;
    // 按钮常驻：有新版就高亮成「更新到 vX.Y.Z」，没有就是普通的「更新」
    badge.textContent = has ? '更新到 v' + state.updateInfo.latest : '更新';
    badge.style.borderColor = has ? '#f5a524' : '';
    badge.style.color = has ? '#ffd08a' : '';
  }
  if (state.tab === 'settings') render();
  return state.updateInfo;
}

/** 更新时轮询下载进度，把百分比写到按钮上；返回停止函数 */
function trackUpdateProgress(btn) {
  const base = btn ? btn.textContent : '';
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const p = await api('/api/update/progress');
      if (stopped || !btn) return;
      if (p.phase === 'probing') btn.textContent = '测速中…';
      else if (p.phase === 'installing') btn.textContent = '安装中…';
      else if (p.active && p.total > 0) {
        const mb = (n) => (n / 1048576).toFixed(1);
        btn.textContent = p.percent + '% (' + mb(p.got) + '/' + mb(p.total) + 'MB)';
      } else if (p.active) btn.textContent = '下载中…';
    } catch { /* 服务在重启时会连不上，忽略 */ }
    if (!stopped) setTimeout(tick, 400);
  };
  tick();
  return () => { stopped = true; if (btn) btn.textContent = base; };
}

/** 等新版本起来：轮询 /api/status，版本变了就刷新页面 */
async function waitForRestart(expect) {
  const box = document.getElementById('up-name');
  const started = Date.now();
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    if (box) box.textContent = '正在重启…（' + Math.round((Date.now() - started) / 1000) + 's）';
    try {
      const r = await fetch('/api/status', { cache: 'no-store' });
      const j = await r.json();
      const v = j && j.data && j.data.version;
      if (v && (!expect || v === expect)) {
        if (box) box.textContent = '已更新到 v' + v + '，刷新中…';
        location.reload();
        return;
      }
    } catch { /* 服务正在重启，继续等 */ }
  }
  if (box) box.textContent = '重启超时：请关掉软件窗口重新打开（新版本文件已经就位）';
}

/** 只刷新代理页的选择工具条（避免每点一个勾就整表重绘） */
function updatePxBar() {
  const bar = document.getElementById('px-bar');
  if (!bar) return;
  const n = state.pxSel.size;
  bar.innerHTML = n
    ? `<span class="tag" style="color:#9ecbff">已选 ${n} 条</span>
       <button class="btn sm danger" data-action="px-batch-del">批量删除</button>
       <button class="btn sm ghost" data-action="px-sel-clear">取消选择</button>`
    : `<span class="muted" style="font-size:12.5px">勾选后可批量删除；删除后绑定它的环境会自动解绑（不会带着死代理启动）</span>`;
  const all = document.getElementById('px-all');
  if (all) all.checked = state.proxies.length > 0 && state.proxies.every((x) => state.pxSel.has(x.id));
}

function selBarHtml() {
  const n = state.selected.size;
  if (!n) {
    return `<span class="muted" style="font-size:12.5px">勾选后可批量启动 / 停止 / 删除 · 每个环境独立目录、独立指纹、独立代理</span>`;
  }
  return `<span class="tag" style="color:#9ecbff">已选 ${n} 个</span>
    <button class="btn sm" data-action="batch-start">批量启动</button>
    <button class="btn sm" data-action="batch-stop">批量停止</button>
    <button class="btn sm danger" data-action="batch-del">批量删除</button>
    <button class="btn sm ghost" data-action="sel-clear">取消选择</button>`;
}

/* ============ 渲染：环境 ============ */
function renderEnvs() {
  const sel = state.selected || new Set();
  const rows = state.envs.map((e) => {
    const proxy = e.proxy
      ? `<span class="tag" title="${esc(e.proxy.url)}">${esc(e.proxy.name)}${e.proxy.region ? ' · ' + esc(e.proxy.region) : ''}</span>`
      : '<span class="muted">直连</span>';
    const st = e.running
      ? `<span class="pill run"><span class="dot"></span>运行中</span>`
      : `<span class="pill">空闲</span>`;
    const port = e.running && e.debug_port ? `<div class="muted mono" style="font-size:11.5px">:${e.debug_port}</div>` : '';
    return `
      <tr>
        <td><input type="checkbox" data-action="sel" data-id="${e.id}" ${sel.has(e.id) ? 'checked' : ''} /></td>
        <td>
          <div style="font-weight:500">${esc(e.name)}</div>
          <div class="muted" style="font-size:11.5px">
            <span class="tag">${esc(e.group_name)}</span>
            ${e.external ? `<span class="tag" style="color:#9ecbff">外部内核 :${e.cdp_port}</span>` : ''}
            ${e.ua_mode === 'spoof' ? '<span class="tag">UA伪装</span>' : '<span class="tag">原生UA</span>'}
            ${e.has_login ? `<span class="tag" style="color:#7ee2a8">账号 ${esc(e.login_user)}</span>` : ''}
            ${e.problems && e.problems.length ? '<span class="tag" style="color:#ffd08a">画像异常</span>' : ''}
          </div>
        </td>
        <td>${esc(e.os_label)}<div class="muted" style="font-size:11.5px">${esc(e.fingerprint.screen)} · ${e.fingerprint.cores}核</div></td>
        <td class="mono" style="font-size:12px">
          ${e.external
            ? '<span class="muted" style="font-family:inherit">由外部内核决定</span>'
            : `${esc(e.lang)} · ${esc(e.timezone)}
          <div class="muted" style="font-size:11px;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.fingerprint.webgl)}</div>`}
        </td>
        <td>${proxy}</td>
        <td>${st}${port}</td>
        <td>
          <div class="row">
            ${e.running
              ? `<button class="btn sm danger" data-action="stop" data-id="${e.id}">停止</button>
                 <button class="btn sm ${state.translated && state.translated.has(e.id) ? '' : 'ghost'}" data-action="translate" data-id="${e.id}" title="整页翻译成中文（再点一次还原原文）">${state.translated && state.translated.has(e.id) ? '还原原文' : '译中文'}</button>`
              : `<button class="btn sm primary" data-action="start" data-id="${e.id}">启动</button>`}
            <button class="btn sm ghost" data-action="edit" data-id="${e.id}">编辑</button>
            ${e.external ? '' : `<button class="btn sm ghost" data-action="fp" data-id="${e.id}">指纹</button>`}
            <button class="btn sm ghost" data-action="dup" data-id="${e.id}">复制</button>
            <button class="btn sm ghost danger" data-action="del" data-id="${e.id}">删除</button>
          </div>
        </td>
      </tr>`;
  }).join('');

  const selCount = sel.size;
  const runningCount = state.envs.filter((e) => e.running).length;
  return `
    <div class="row" style="margin-bottom:14px;flex-wrap:wrap">
      <button class="btn primary" data-action="new-env">+ 新建环境</button>
      <button class="btn" data-action="batch-new">⚡ 批量创建</button>
      <button class="btn" data-action="batch-open">☁ 从平台开户</button>
      <button class="btn" data-action="tile">▦ 排列窗口</button>
      <button class="btn ${state.sync && state.sync.on ? 'primary' : ''}" data-action="sync-open">
        ⇄ 同步操作${state.sync && state.sync.on ? '（进行中）' : ''}
      </button>
      <span class="pill ${runningCount ? 'run' : ''}"><span class="dot"></span>运行中 ${runningCount}</span>
      <span id="selbar" class="row" style="gap:8px">${selBarHtml()}</span>
    </div>
    <div class="card">
      ${state.envs.length ? `
      <table>
        <thead><tr>
          <th style="width:34px"><input type="checkbox" data-action="sel-all" ${selCount && selCount === state.envs.length ? 'checked' : ''} /></th>
          <th style="width:20%">环境</th><th style="width:13%">系统</th><th style="width:20%">指纹</th>
          <th style="width:13%">代理</th><th style="width:9%">状态</th><th>操作</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<div class="empty">还没有环境，点「新建环境」或「批量创建」开始</div>`}
    </div>`;
}

/* ============ 渲染：代理 ============ */
function renderProxies() {
  const hasKey = !!state.extractHasKey;
  const sel = state.pxSel || new Set();
  const allChecked = state.proxies.length > 0 && state.proxies.every((x) => sel.has(x.id));

  const rows = state.proxies.map((p) => {
    const health = p.health === 'ok'
      ? `<span class="pill run"><span class="dot"></span>可用</span>`
      : p.health === 'fail' ? `<span class="pill err">不可用</span>` : `<span class="pill">未检测</span>`;
    return `
      <tr>
        <td style="width:34px"><input type="checkbox" data-px="${p.id}" ${sel.has(p.id) ? 'checked' : ''} /></td>
        <td>${esc(p.name)}</td>
        <td class="mono" style="font-size:12px">${esc(p.url_masked)}</td>
        <td>
          <div>${esc(p.region || '—')}</div>
          ${p.zip ? `<div class="mono" style="font-size:11.5px;color:#ffd08a">邮编 ${esc(p.zip)}</div>` : ''}
          ${p.isp ? `<div style="font-size:11.5px;color:var(--muted)">${esc(p.isp)}${p.hosting === 1 ? ' · 机房标记' : ''}</div>` : ''}
          ${p.sticky_minutes
            ? `<div style="font-size:11.5px;color:#7fd6a0">IP 固定 ${p.sticky_minutes} 分钟</div>`
            : (p.session_pinned
              ? '<div style="font-size:11.5px;color:#7fd6a0">会话固定</div>'
              : '<div style="font-size:11.5px;color:#ff9b95">每次请求换 IP · 答题会因 IP 变化作废</div>')}
        </td>
        <td class="mono">${esc(p.exit_ip || '—')}</td>
        <td>${p.latency ? p.latency + ' ms' : '—'}</td>
        <td>${health}</td>
        <td>
          <div class="row">
            <button class="btn sm" data-action="check-proxy" data-id="${p.id}">检测</button>
            <button class="btn sm ghost danger" data-action="del-proxy" data-id="${p.id}">删除</button>
          </div>
        </td>
      </tr>`;
  }).join('');

  const bar = sel.size
    ? `<span class="tag" style="color:#9ecbff">已选 ${sel.size} 条</span>
       <button class="btn sm danger" data-action="px-batch-del">批量删除</button>
       <button class="btn sm ghost" data-action="px-sel-clear">取消选择</button>`
    : `<span class="muted" style="font-size:12.5px">勾选后可批量删除；删除后绑定它的环境会自动解绑（不会带着死代理启动）</span>`;

  return `
    <div class="card" style="padding:16px;margin-bottom:16px">
      <div class="form">
        <div class="field">
          <label>代理名称</label>
          <input id="px-name" placeholder="美国住宅-01" />
        </div>
        <div class="field">
          <label>代理地址</label>
          <input id="px-url" class="mono" placeholder="socks5://user:pass@1.2.3.4:1080 或 1.2.3.4:8080:user:pass" />
        </div>
        <div class="field full">
          <div class="row">
            <button class="btn primary" data-action="add-proxy">添加并检测</button>
            <span class="muted" style="font-size:12px">支持 http / https / socks5，账密直接写在 URL 里</span>
          </div>
        </div>
      </div>
    </div>
    <div class="card" style="padding:16px;margin-bottom:16px">
      <div class="section-title" style="margin-top:0">从云枢提取代理</div>
      <div class="form">
        <div class="field full">
          <label>云枢 Key（每个账号各存各的）</label>
          <div class="row">
            <input id="px-key" type="password" class="mono" placeholder="${hasKey ? '已保存，留空则继续用现有的' : '在 ip.zyxinxi.com 控制台里，形如 pk_…'}" style="flex:1" />
            <button class="btn" data-action="proxy-key-save">${hasKey ? '换一把' : '保存'}</button>
            ${hasKey ? '<button class="btn danger" data-action="proxy-key-clear">清除</button>' : ''}
          </div>
        </div>
        <div class="field">
          <label>数量</label>
          <input id="px-num" type="number" min="1" max="100" value="10" />
        </div>
        <div class="field">
          <label>国家（可选，两位字母）</label>
          <input id="px-cc" class="mono" placeholder="us / de / jp" maxlength="2" />
        </div>
        <div class="field">
          <label>线路</label>
          <select id="px-zone">
            <option value="upro" selected>udealproxy（住宅为主）</option>
            <option value="dc">Bright Data（机房为主）</option>
            <option value="">自动（按权重）</option>
          </select>
        </div>
        <div class="field full">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" id="px-resi" checked style="width:auto" />
            只要住宅 IP（提取时自动过滤机房/云主机）
          </label>
        </div>
        <div class="field full">
          <div class="row">
            <button class="btn primary" data-action="proxy-extract" ${hasKey ? '' : 'disabled'}>提取并添加</button>
            <span class="muted" style="font-size:12px">一次最多 100 条，每条带独立会话（出口 IP 固定），直接进下面的列表</span>
          </div>
        </div>
      </div>
      ${hasKey
        ? ''
        : '<div class="hint" style="margin-top:6px;color:#ffd08a">还没填云枢 Key：每个账号各填自己的一把，填完保存才能提取代理。</div>'}
      ${state.extractError ? '<div class="hint" style="margin-top:6px;color:#ff9b95">上次提取失败：' + esc(state.extractError) + '</div>' : ''}
    </div>
    <div class="row" id="px-bar" style="margin-bottom:10px;flex-wrap:wrap">${bar}</div>
    <div class="card">
      ${state.proxies.length ? `
      <table>
        <thead><tr>
          <th style="width:34px"><input type="checkbox" id="px-all" ${allChecked ? 'checked' : ''} /></th>
          <th>名称</th><th>地址</th><th>地区</th><th>出口 IP</th><th>延迟</th><th>状态</th><th>操作</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>` : `<div class="empty">还没有代理</div>`}
    </div>`;
}

/* ============ 渲染：设置 ============ */
function renderSettings() {
  const browsers = (state.status.browsers || []).map((b) =>
    `<div class="row" style="padding:6px 0">
       <span class="tag">${esc(b.label)}</span>
       <span class="mono muted" style="font-size:12px">${esc(b.path)}</span>
     </div>`).join('') || '<div class="muted">未检测到已安装的 Chromium 内核</div>';

  const port = location.port || 80;
  const sample = `# 1. 拉起环境（返回 CDP 地址）
curl "http://127.0.0.1:${port}/api/v1/browser/start?user_id=<环境ID>"

# 2. Playwright 直接连上
const browser = await chromium.connectOverCDP(wsUrl);
const ctx = browser.contexts()[0];
const page = ctx.pages()[0] || await ctx.newPage();

# 3. Puppeteer 同理
const browser = await puppeteer.connect({ browserWSEndpoint: wsUrl });`;

  return `
    <div class="grid2">
      <div>
        <div class="section-title">默认内核</div>
        <div class="card" style="padding:16px">
          <div class="field">
            <label>可执行文件路径（留空则自动探测）</label>
            <input id="set-exe" class="mono" value="${esc(state.status.default_exe || '')}" placeholder="C:\\Program Files\\...\\chrome.exe" />
            <div class="hint">换 VirtualBrowser / 自编译 Chromium 时，把它的 exe 路径填这里。</div>
          </div>
          <div class="row" style="margin-top:12px">
            <button class="btn primary" data-action="save-exe">保存</button>
          </div>
          <div class="section-title" style="margin-bottom:6px">已检测到</div>
          ${browsers}
        </div>

        <div class="section-title">运行信息</div>
        <div class="card" style="padding:16px">
          <div class="row" style="justify-content:space-between;padding:4px 0">
            <span class="muted">服务端口</span><span class="mono">${esc(location.host)}</span>
          </div>
          <div class="row" style="justify-content:space-between;padding:4px 0">
            <span class="muted">数据目录</span><span class="mono" style="font-size:12px">${esc(state.status.data_dir)}</span>
          </div>
          <div class="row" style="justify-content:space-between;padding:4px 0">
            <span class="muted">Node</span><span class="mono">${esc(state.status.node)}</span>
          </div>
          <div class="row" style="justify-content:space-between;padding:4px 0">
            <span class="muted">运行中</span><span class="mono">${state.status.running.length} 个</span>
          </div>
        </div>

        <div class="section-title">手动更新 / 回滚</div>
        <div class="card" style="padding:16px">
          <div class="row" style="justify-content:space-between;padding:4px 0">
            <span class="muted">当前版本</span><span class="mono">v${esc(state.status.version)}</span>
          </div>
          <div class="hint" style="margin:10px 0">
            平时直接点右上角「更新」即可。连不上版本服务器时，可以在这里选「影匣-vX.Y.Z-绿色版.zip」手动更新，
            只覆盖程序文件，<b>data/ 原样保留</b>。
          </div>
          <input type="file" id="up-file" accept=".zip" style="display:none" />
          <div class="row" style="flex-wrap:wrap">
            <button class="btn" data-action="update-pick">选择更新包…</button>
            <button class="btn" data-action="update-apply">从文件更新</button>
            <button class="btn ghost" data-action="update-rollback">回滚上一版</button>
          </div>
          <div class="muted" id="up-name" style="font-size:12px;margin-top:8px">未选择文件</div>
          <div class="field" style="margin-top:12px">
            <label>版本服务器（latest.json）</label>
            <input class="mono" data-setting="update.manifest" value="${esc(state.settings['update.manifest'] || 'https://yx.zyxinxi.com/fp/latest.json')}" />
          </div>
        </div>

        <div class="section-title">行为</div>
        <div class="card" style="padding:16px">
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
            <input type="checkbox" data-setting="ui.auto_tile" ${state.settings['ui.auto_tile'] !== false ? 'checked' : ''} style="width:auto" />
            批量启动完成后自动排列窗口
          </label>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:10px">
            <input type="checkbox" data-setting="ui.fp_tab" ${state.settings['ui.fp_tab'] !== false ? 'checked' : ''} style="width:auto" />
            启动环境时额外打开「环境指纹」标签页
          </label>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:10px">
            <input type="checkbox" data-setting="ui.block_devtools" ${state.settings['ui.block_devtools'] !== false ? 'checked' : ''} style="width:auto" />
            拦截 F12 / Ctrl+Shift+I（防止误开开发者工具导致页面被 debugger 卡住）
          </label>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:10px">
            <input type="checkbox" data-setting="launch.require_proxy" ${state.settings['launch.require_proxy'] !== false ? 'checked' : ''} style="width:auto" />
            没有绑定代理时禁止启动环境
          </label>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:10px">
            <input type="checkbox" data-setting="launch.align_geo" ${state.settings['launch.align_geo'] !== false ? 'checked' : ''} style="width:auto" />
            启动时按出口国家自动对齐时区 / 语言
          </label>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:10px">
            <input type="checkbox" data-setting="launch.align_tz" ${state.settings['launch.align_tz'] !== false ? 'checked' : ''} style="width:auto" />
            再按出口时区精确对齐（同一国家多个时区也能对上，如美国 Chicago / New York）
          </label>
          <label style="display:flex;align-items:center;gap:8px;cursor:pointer;margin-top:10px">
            <input type="checkbox" data-setting="kernel.font_spoof_crossos" ${state.settings['kernel.font_spoof_crossos'] === true ? 'checked' : ''} style="width:auto" />
            跨系统画像（Windows 上开 Mac/Linux）保留字体伪装
          </label>
          <div class="hint" style="margin-top:4px">
            默认关闭：本机没有 PingFang 等 macOS 字体时，开启会让页面里的中文变成方块。
            只有在本机装好 macOS 那套字体后才建议打开。
          </div>
          <div class="hint" style="margin-top:8px">
            指纹页显示这个浏览器真实报出来的 UA、时区、WebGL、Canvas 等，方便核对。
            「没有代理时禁止启动」在整机走全局 VPN 时可以关掉，此时会按本机出口 IP 校准；
            关掉「自动对齐」则时区/语言与出口国家不符时直接报错，不会悄悄改配置。
          </div>
        </div>
      </div>

      <div>
        <div class="section-title">整页翻译</div>
        <div class="card" style="padding:16px">
          <div class="form">
            <div class="field">
              <label>显示方式</label>
              <select data-setting="translate.mode">
                <option value="replace" ${state.settings['translate.mode'] === 'bilingual' ? '' : 'selected'}>直接替换（默认）</option>
                <option value="bilingual" ${state.settings['translate.mode'] === 'bilingual' ? 'selected' : ''}>双语对照</option>
              </select>
            </div>
            <div class="field">
              <label>自动翻译</label>
              <select data-setting="translate.auto">
                <option value="off" ${state.settings['translate.auto'] !== 'whitelist' ? 'selected' : ''}>关闭（手动点「译」）</option>
                <option value="whitelist" ${state.settings['translate.auto'] === 'whitelist' ? 'selected' : ''}>只翻白名单里的站点</option>
              </select>
            </div>
            <div class="field full">
              <label>自动翻译的站点（每行一个域名，支持子域匹配）</label>
              <textarea id="set-tr-domains" rows="3" class="mono" placeholder="en.wikipedia.org&#10;news.ycombinator.com">${esc(state.settings['translate.domains'] || '')}</textarea>
            </div>
            <div class="field full">
              <div class="row">
                <button class="btn" data-action="save-tr-domains">保存白名单</button>
                <span class="muted" style="font-size:12px">翻译请求由本机服务发出，站点 CSP 拦不住；环境没在运行时不可用</span>
              </div>
            </div>
          </div>
          <div class="hint" style="margin-top:8px">
            手动用法：环境列表里运行中的环境点「译」→ 当前页变中文，再点「原文」还原。
            自动翻译只在打开白名单站点时触发，答题/表单类站点建议不要加进来。
          </div>
        </div>

        <div class="section-title">平台对接（survey-hub）</div>
        <div class="card" style="padding:16px">
          <div class="field">
            <label>平台地址</label>
            <input id="set-survey-base" class="mono" value="${esc(state.settings['survey.base'] || 'https://zyxinxi.com')}" placeholder="https://zyxinxi.com" />
            <div class="hint">用平台账号登录本软件、以及调用「批量开户」都走这个地址。</div>
          </div>
          <div class="field" style="margin-top:12px">
            <label>账号登录页（建环境时的启动页）</label>
            <input id="set-survey-login" class="mono" value="${esc(state.settings['survey.login_url'] || 'https://zyxinxi.com/login')}" />
          </div>
          <div class="field" style="margin-top:12px">
            <label>管理员账号（平台用户名，多个用逗号分隔）</label>
            <input id="set-admins" class="mono" value="${esc(state.settings['auth.admins'] || '')}" placeholder="平台用户名，多个用逗号分隔" />
            <div class="hint">名单里的账号登录后就是管理员（能配云枢 Key、管用户、改全局设置）；其他账号都是普通成员，但照样能提取代理。</div>
          </div>
          <div class="row" style="margin-top:12px">
            <button class="btn primary" data-action="save-survey">保存</button>
          </div>
        </div>

        <div class="section-title">全局快捷键（在浏览器窗口里也能用）</div>
        <div class="card" style="padding:16px">
          <div class="row" style="justify-content:space-between;padding:5px 0">
            <span>排列窗口</span><span class="mono">Ctrl + Alt + Z</span>
          </div>
          <div class="row" style="justify-content:space-between;padding:5px 0">
            <span>开启 / 停止同步</span><span class="mono">Ctrl + Alt + S</span>
          </div>
          <div class="row" style="justify-content:space-between;padding:5px 0">
            <span>翻译当前窗口（再按一次还原原文）</span><span class="mono">Ctrl + Alt + A</span>
          </div>
          <div class="hint" style="margin-top:8px">
            同步默认把「第一个运行中的环境」当主控，其余全部作为目标；再按一次停止。
            翻译作用于「当前鼠标所在的那个环境窗口」，翻过再按一次还原。
          </div>
          </div>
        </div>

        <div style="grid-column:1/-1">
        <div class="section-title">脚本接入（兼容 AdsPower 协议）</div>
        <div class="card" style="padding:16px">
          <pre class="code">${esc(sample)}</pre>
          <div class="muted" style="font-size:12px;margin-top:10px">
            把原脚本里的 <span class="mono">127.0.0.1:50325</span> 换成当前端口即可，其余不用改。
          </div>
        </div>
        </div>
      </div>
    </div>`;
}

/* ============ 渲染：日志 ============ */
function renderAudit() {
  const rows = state.audit.map((a) => `
    <tr>
      <td class="mono" style="font-size:12px">${fmtTime(a.ts)}</td>
      <td><span class="tag">${esc(a.action)}</span></td>
      <td class="mono" style="font-size:12px">${esc(a.env_id || '—')}</td>
      <td class="mono muted" style="font-size:12px;max-width:520px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.detail)}</td>
    </tr>`).join('');
  return `<div class="card">
    ${state.audit.length ? `<table><thead><tr><th style="width:130px">时间</th><th style="width:120px">动作</th><th style="width:200px">环境</th><th>详情</th></tr></thead><tbody>${rows}</tbody></table>`
      : '<div class="empty">暂无日志</div>'}
  </div>`;
}

/* ============ 渲染：脚本 ============ */
function renderApps() {
  const rows = state.apps.map((a) => `
    <tr>
      <td>
        <div style="font-weight:500">${esc(a.name)} ${a.builtin ? '<span class="tag">内置</span>' : ''}</div>
        <div class="muted" style="font-size:12px">${esc(a.description || '')}</div>
      </td>
      <td><span class="pill ${a.enabled ? 'run' : ''}">${a.enabled ? '已启用' : '已关闭'}</span></td>
      <td>
        <div class="row">
          <button class="btn sm" data-action="app-toggle" data-id="${a.id}" data-on="${a.enabled ? 1 : 0}">${a.enabled ? '关闭' : '启用'}</button>
          ${a.builtin ? '' : `<button class="btn sm ghost danger" data-action="app-del" data-id="${a.id}">删除</button>`}
        </div>
      </td>
    </tr>`).join('');

  return `
    <div class="hint" style="margin-bottom:12px">
      <b>脚本 = 一段注入到每个页面的 JS</b>（新开的标签也生效），几 KB、零启动开销、不留扩展痕迹，
      适合暗色、去广告、快捷键、自动填表这类轻量改造。
      需要完整扩展能力（后台、右键菜单、自己的存储、跨标签）时，去「插件」页装真正的 Chrome 扩展。
      已经开着的环境要重启一次才会加载新脚本。
    </div>
    <div class="card">
      ${state.apps.length
        ? `<table><thead><tr><th>脚本</th><th style="width:110px">状态</th><th style="width:160px">操作</th></tr></thead><tbody>${rows}</tbody></table>`
        : '<div class="empty">还没有脚本</div>'}
    </div>
    <div class="card" style="padding:16px;margin-top:16px">
      <div class="section-title" style="margin-top:0">新增脚本</div>
      <div class="form">
        <div class="field"><label>名称</label><input id="ap-name" placeholder="例如：自动填写表单" /></div>
        <div class="field"><label>说明</label><input id="ap-desc" placeholder="做什么用的" /></div>
        <div class="field full">
          <label>脚本（在每个页面执行，可用 document / fetch / setTimeout）</label>
          <textarea id="ap-code" rows="6" class="mono" placeholder="// 例：document.body.style.zoom = '1.1'"></textarea>
        </div>
        <div class="field full">
          <button class="btn primary" data-action="app-add">添加</button>
        </div>
      </div>
    </div>`;
}

/* ============ 渲染：插件 ============ */
function renderExts() {
  const rows = state.exts.map((x) => `
    <tr>
      <td>
        <div style="font-weight:500">
          ${esc(x.name)}
          ${x.ok ? '' : '<span class="tag" style="color:#ff9d9d">文件缺失</span>'}
        </div>
        <div class="muted" style="font-size:12px">
          ${x.version ? 'v' + esc(x.version) + ' · ' : ''}${x.source === 'store' ? 'Chrome 商店' : '本地上传'}
          ${x.store_id ? ' · ' + esc(String(x.store_id).slice(0, 10)) + '…' : ''}
        </div>
      </td>
      <td class="mono" style="font-size:12px">${x.size ? (x.size / 1024 / 1024).toFixed(2) + ' MB' : '—'}</td>
      <td><span class="pill ${x.enabled ? 'run' : ''}">${x.enabled ? '已启用' : '已关闭'}</span></td>
      <td>
        <div class="row">
          <button class="btn sm" data-action="ext-toggle" data-id="${x.id}" data-on="${x.enabled ? 1 : 0}">${x.enabled ? '关闭' : '启用'}</button>
          <button class="btn sm ghost danger" data-action="ext-del" data-id="${x.id}">删除</button>
        </div>
      </td>
    </tr>`).join('');

  return `
    <div class="hint" style="margin-bottom:12px">
      插件是<b>真正的 Chrome 扩展</b>：启动环境时装进浏览器，有完整的扩展 API 和自带 UI。
      它比「脚本」强（能发自己的请求、绕开站点 CSP、有后台和右键菜单），但体积大、启动时多一步、
      也会让页面更容易看出「装了扩展」——只在需要现成工具时才装。
      已经开着的环境要重启一次才会装上去。
    </div>
    <div class="card">
      ${state.exts.length
        ? `<table><thead><tr><th>插件</th><th style="width:100px">大小</th><th style="width:100px">状态</th><th style="width:170px">操作</th></tr></thead><tbody>${rows}</tbody></table>`
        : '<div class="empty">还没有插件。可以从 Chrome 商店安装，或上传 CRX / ZIP。</div>'}
    </div>
    <div class="card" style="padding:16px;margin-top:16px">
      <div class="section-title" style="margin-top:0">从 Chrome 商店安装</div>
      <div class="form">
        <div class="field full">
          <label>商店 ID 或商店链接</label>
          <input id="ext-store" class="mono" placeholder="aapbdbdomjkkjkaonfhkkikfgjllcleb（谷歌翻译）" />
        </div>
        <div class="field full">
          <div class="row">
            <button class="btn primary" data-action="ext-store">安装</button>
            <span class="muted" style="font-size:12px">走本机网络下载（不是环境代理）；装好后可在环境里更新/离线使用</span>
          </div>
        </div>
      </div>
    </div>
    <div class="card" style="padding:16px;margin-top:16px">
      <div class="section-title" style="margin-top:0">上传 CRX / ZIP</div>
      <div class="hint" style="margin-bottom:10px">
        CRX 是从商店下载的安装包；ZIP 是解包后的扩展目录（根目录要有 manifest.json）。
      </div>
      <div class="row">
        <input type="file" id="ext-file" accept=".crx,.zip" style="max-width:420px" />
        <button class="btn" data-action="ext-upload">上传并安装</button>
      </div>
    </div>`;
}

/* ============ 渲染：用户 ============ */
function renderUsers() {
  const rows = state.users.map((u) => `
    <tr>
      <td>${esc(u.username)} ${u.id === (state.me && state.me.id) ? '<span class="tag">当前</span>' : ''}</td>
      <td><span class="pill ${u.role === 'admin' ? 'run' : ''}">${u.role === 'admin' ? '管理员' : '成员'}</span></td>
      <td class="muted" style="font-size:12px">${u.last_login ? fmtTime(u.last_login) : '从未登录'}</td>
      <td>
        <div class="row">
          <button class="btn sm ghost" data-action="user-pass" data-id="${u.id}" data-name="${esc(u.username)}">改密码</button>
          ${u.id === (state.me && state.me.id) ? '' : `<button class="btn sm ghost danger" data-action="user-del" data-id="${u.id}" data-name="${esc(u.username)}">删除</button>`}
        </div>
      </td>
    </tr>`).join('');

  return `
    <div class="hint" style="margin-bottom:12px">
      同一个数据目录下的成员共享全部环境；日志里会记录是谁操作的。
    </div>
    <div class="card">
      <table><thead><tr><th>用户名</th><th style="width:110px">角色</th><th style="width:160px">最后登录</th><th style="width:200px">操作</th></tr></thead>
      <tbody>${rows}</tbody></table>
    </div>
    <div class="card" style="padding:16px;margin-top:16px">
      <div class="section-title" style="margin-top:0">新增成员</div>
      <div class="form">
        <div class="field"><label>用户名</label><input id="us-name" placeholder="至少 2 个字符" /></div>
        <div class="field"><label>密码</label><input id="us-pass" type="password" placeholder="至少 6 位" /></div>
        <div class="field"><label>角色</label>
          <select id="us-role"><option value="member">成员</option><option value="admin">管理员</option></select>
        </div>
        <div class="field"><label>&nbsp;</label><button class="btn primary" data-action="user-add">添加</button></div>
      </div>
    </div>`;
}

/* ============ 渲染：实时指纹 ============ */
function renderLive() {
  const list = state.live || [];
  if (!list.length) {
    return `<div class="empty">
      没有正在运行的环境。<br /><br />
      这个页面显示的是<b>浏览器真正报出来的指纹</b>（不是配置里生成的），
      启动环境后回来刷新即可看到。
    </div>`;
  }

  const rows = list.map((x) => {
    const l = x.live || {};
    const ok = x.ok && !(x.diffs && x.diffs.length);
    const badge = !x.ok
      ? `<span class="pill err">读取失败</span>`
      : (x.diffs && x.diffs.length)
        ? `<span class="pill warn">${esc(x.diffs.join('、'))} 不一致</span>`
        : `<span class="pill run"><span class="dot"></span>一致</span>`;
    return `
      <tr>
        <td>
          <div style="font-weight:500">${esc(x.name)}</div>
          <div class="muted" style="font-size:11.5px">${esc((x.expect && x.expect.os) || '')}</div>
        </td>
        <td>${badge}</td>
        <td class="mono" style="font-size:11.5px;max-width:250px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
            title="${esc(l.ua || '')}">${esc((l.ua || '').slice(0, 46) || '—')}</td>
        <td class="mono" style="font-size:12px">${esc(l.lang || '—')}<div class="muted" style="font-size:11px">${esc((l.langs || []).join(','))}</div></td>
        <td class="mono" style="font-size:12px">${esc(l.tz || '—')}<div class="muted" style="font-size:11px">offset ${l.tzOffset == null ? '—' : l.tzOffset}</div></td>
        <td class="mono" style="font-size:12px;white-space:nowrap">${l.cores || '—'} 核 / ${l.memory || '—'} G</td>
        <td class="mono" style="font-size:12px;white-space:nowrap">${esc(l.screen || '—')} @${l.dpr || '—'}x</td>
        <td class="mono" style="font-size:11.5px;max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap"
            title="${esc(l.glRenderer || '')}">${esc(l.glRenderer || '—')}</td>
        <td class="mono" style="font-size:12px">${esc(l.canvas || '—')}</td>
        <td>${l.webdriver === false ? '<span class="tag">false</span>' : '<span class="tag" style="color:#ffd08a">' + esc(String(l.webdriver)) + '</span>'}</td>
      </tr>`;
  }).join('');

  const bad = list.filter((x) => x.ok && x.diffs && x.diffs.length).length;
  return `
    <div class="row" style="margin-bottom:14px">
      <button class="btn primary" data-action="live-refresh">重新读取</button>
      <span class="muted" style="font-size:12.5px">
        共 ${list.length} 个运行中${bad ? `，<span style="color:#ffd08a">${bad} 个和配置不一致</span>` : '，全部与配置一致'}
      </span>
    </div>
    <div class="card">
      <table>
        <thead><tr>
          <th style="width:12%">环境</th><th style="width:9%">一致性</th><th style="width:20%">User-Agent</th>
          <th style="width:9%">语言</th><th style="width:11%">时区</th><th style="width:9%">CPU/内存</th>
          <th style="width:9%">屏幕</th><th style="width:16%">WebGL</th><th style="width:7%">Canvas</th><th style="width:6%">webdriver</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

/* ============ 主渲染 ============ */
function render() {
  const titles = { envs: '环境', proxies: '代理', live: '指纹', apps: '脚本', exts: '插件', users: '用户', settings: '设置', audit: '日志' };
  $('#title').textContent = titles[state.tab] || '';
  document.querySelectorAll('#nav button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === state.tab);
  });
  const box = $('#content');
  if (state.tab === 'envs') box.innerHTML = renderEnvs();
  else if (state.tab === 'proxies') box.innerHTML = renderProxies();
  else if (state.tab === 'live') box.innerHTML = renderLive();
  else if (state.tab === 'apps') box.innerHTML = renderApps();
  else if (state.tab === 'exts') box.innerHTML = renderExts();
  else if (state.tab === 'users') box.innerHTML = renderUsers();
  else if (state.tab === 'settings') box.innerHTML = renderSettings();
  else box.innerHTML = renderAudit();
}

/* ============ 弹窗 ============ */
function closeModal() { $('#modal-root').innerHTML = ''; }

/** 只刷新选择工具条，不重绘整张表（否则连续勾选会丢状态） */
function refreshSelBar() {
  const bar = $('#selbar');
  if (bar) bar.innerHTML = selBarHtml();
  const head = document.querySelector('thead input[type=checkbox]');
  if (head) {
    head.checked = state.selected.size > 0 && state.selected.size === state.envs.length;
    head.indeterminate = state.selected.size > 0 && state.selected.size < state.envs.length;
  }
}

function openModal(title, bodyHtml, footerHtml) {
  $('#modal-root').innerHTML = `
    <div class="mask">
      <div class="modal">
        <header>${esc(title)}<button class="x" data-action="close-modal">×</button></header>
        <div class="body">${bodyHtml}</div>
        <footer>${footerHtml}</footer>
      </div>
    </div>`;
}

function envModal(env) {
  const e = env || {
    name: '', group_name: '默认', os_family: 'win11', browser_kind: 'edge', exe_path: '',
    ua_mode: 'native', proxy_id: '', lang: 'zh-CN', timezone: 'Asia/Shanghai',
    width: 1536, height: 864, homepage: '', note: '',
  };
  const osOpts = Object.entries(state.meta.os).map(([k, v]) =>
    `<option value="${k}" ${e.os_family === k ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  const pxOpts = ['<option value="">不使用代理（直连）</option>']
    .concat(state.proxies.map((p) => `<option value="${p.id}" ${e.proxy_id === p.id ? 'selected' : ''}>${esc(p.name)} · ${esc(p.url_masked)}</option>`))
    .join('');
  const langOpts = Object.keys(state.meta.lang).map((k) =>
    `<option value="${k}" ${e.lang === k ? 'selected' : ''}>${k}</option>`).join('');

  openModal(env ? '编辑环境' : '新建环境', `
    <div class="form">
      <div class="field">
        <label>环境名称</label>
        <input id="f-name" value="${esc(e.name)}" placeholder="店铺A-美国站" />
      </div>
      <div class="field">
        <label>分组</label>
        <input id="f-group" value="${esc(e.group_name)}" placeholder="默认" />
      </div>
      <div class="field">
        <label>操作系统画像</label>
        <select id="f-os">${osOpts}</select>
      </div>
      <div class="field">
        <label>UA 模式</label>
        <select id="f-ua">
          <option value="native" ${e.ua_mode === 'native' ? 'selected' : ''}>原生（推荐，和真实内核一致）</option>
          <option value="spoof" ${e.ua_mode === 'spoof' ? 'selected' : ''}>伪装（按画像改写 UA 与 UA-CH）</option>
        </select>
      </div>
      <div class="field full">
        <label>代理</label>
        <div class="row">
          <select id="f-proxy" style="flex:1">${pxOpts}</select>
          <button class="btn" data-action="align-proxy">按 IP 对齐时区</button>
        </div>
        <div class="hint">时区、语言必须和出口 IP 一致，这是最容易被识破的地方。</div>
      </div>
      <div class="field">
        <label>语言</label>
        <select id="f-lang">${langOpts}</select>
      </div>
      <div class="field">
        <label>时区</label>
        <input id="f-tz" class="mono" value="${esc(e.timezone)}" />
      </div>
      <div class="field">
        <label>窗口宽</label>
        <input id="f-w" type="number" value="${e.width}" />
      </div>
      <div class="field">
        <label>窗口高</label>
        <input id="f-h" type="number" value="${e.height}" />
      </div>
      <div class="field full">
        <label>启动首页（可留空）</label>
        <input id="f-home" class="mono" value="${esc(e.homepage || '')}" placeholder="https://www.google.com" />
      </div>
      <div class="field full">
        <label>平台账号（可选，打开该站点时自动填写）</label>
        <div class="row" style="gap:8px">
          <input id="f-lurl" class="mono" style="flex:2" value="${esc(e.login_url || '')}" placeholder="登录页网址，如 https://site.com/login" />
          <input id="f-luser" style="flex:1" value="${esc(e.login_user || '')}" placeholder="账号" />
          <input id="f-lpass" type="password" style="flex:1" placeholder="${e.has_login ? '已保存（留空不改）' : '密码'}" />
        </div>
        <div class="hint">密码用 AES-256-GCM 加密存本地；只在网址匹配的站点自动填，不会发到别的网站。</div>
      </div>
      <div class="field full">
        <label>备注</label>
        <textarea id="f-note" rows="2">${esc(e.note)}</textarea>
      </div>
    </div>`, `
      <button class="btn" data-action="close-modal">取消</button>
      <button class="btn primary" data-action="save-env" data-id="${env ? env.id : ''}">保存</button>
    `);
}

function batchModal() {
  const osOpts = Object.entries(state.meta.os).map(([k, v]) =>
    `<option value="${k}">${esc(v.label)}</option>`).join('');
  const pxCount = state.proxies.length;

  openModal('批量创建环境', `
    <div class="form">
      <div class="field">
        <label>数量</label>
        <input id="b-count" type="number" value="10" min="1" max="200" />
      </div>
      <div class="field">
        <label>分组</label>
        <input id="b-group" value="批量创建" />
      </div>
      <div class="field">
        <label>名称前缀</label>
        <input id="b-prefix" value="环境-" />
      </div>
      <div class="field">
        <label>起始序号</label>
        <input id="b-start" type="number" value="1" min="1" />
      </div>
      <div class="field">
        <label>系统画像</label>
        <select id="b-osmode">
          <option value="fixed">固定（推荐）</option>
          <option value="random">随机轮换（Win11 / Win10 / macOS）</option>
        </select>
        <div class="hint">固定成宿主系统最稳；随机只增加表面多样性</div>
      </div>
      <div class="field">
        <label>固定系统</label>
        <select id="b-os">${osOpts}</select>
        <div class="hint">只有上面选「固定」时才生效</div>
      </div>
      <div class="field full">
        <label>代理分配（当前 ${pxCount} 条）</label>
        <select id="b-px">
          <option value="none">不分配（直连）</option>
          <option value="round_robin" ${pxCount ? '' : 'disabled'}>轮流分配（一条代理对多个环境）</option>
          <option value="one_each" ${pxCount ? '' : 'disabled'}>每条代理一个环境（数量以代理数为准）</option>
        </select>
      </div>
      <div class="field full">
        <label>启动首页（可留空）</label>
        <input id="b-home" class="mono" placeholder="https://zyxinxi.com/login" />
        <div class="hint">所有环境用同一个首页；想每个不同就建完再逐个改。</div>
      </div>
      <div class="field full">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="b-align" checked style="width:auto" />
          按代理出口 IP 自动对齐语言和时区
        </label>
        <div class="hint">建议勾选：时区语言和 IP 不一致是最容易被识别的点。</div>
      </div>
      <div class="field full">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="b-spoof" style="width:auto" />
          UA 伪装模式（默认关闭，跟随内核真实 UA 更自然）
        </label>
      </div>
    </div>`, `
      <button class="btn" data-action="close-modal">取消</button>
      <button class="btn primary" data-action="save-batch">创建</button>
    `);
}

async function syncModal() {
  // 先拉一次最新状态，避免用界面上过期的列表判断「有没有运行中的环境」
  try { await loadAll(); render(); } catch (e) { /* 拉不到就按现有状态走 */ }
  const running = state.envs.filter((e) => e.running);
  const st = state.sync || { on: false };
  const nameOf = (id) => {
    const e = state.envs.find((x) => x.id === id);
    return e ? e.name : id;
  };

  if (st.on) {
    openModal('同步操作', `
      <div class="pill run" style="margin-bottom:14px"><span class="dot"></span>同步进行中</div>
      <div style="line-height:2.1">
        主控：<b>${esc(nameOf(st.master))}</b><br />
        目标：${st.targets.map((id) => esc(nameOf(id))).join('、')}<br />
        <span class="muted">已同步：</span>鼠标 <span class="mono">${st.mouse_events || 0}</span> ·
        事件 <span class="mono">${st.events}</span> ·
        跳转 <span class="mono">${st.nav_synced || 0}</span> ·
        新标签 <span class="mono">${st.tabs_synced || 0}</span> ·
        弹窗 <span class="mono">${st.dialogs_synced || 0}</span>
        ${st.dialog_open ? '<br /><span class="pill warn" style="margin-top:6px">有窗口正被弹窗挡住</span>' : ''}
        ${st.whole_window ? '' : '<br /><span class="pill warn" style="margin-top:6px">同步代理未运行，鼠标同步不可用</span>'}
        ${st.last_error ? `<br /><span class="muted">${esc(st.last_error)}</span>` : ''}
      </div>
      <div class="hint" style="margin-top:14px">
        在主控窗口里操作，其他窗口会原样执行：鼠标位置、点击、滚动、输入的文字（含输入法）都逐字跟随。<br />
        开同步时会把各窗口尺寸对齐，坐标才不会偏。<br />
        浏览器自身的工具栏、标签栏只能同步点击，地址栏打字同步不了；但地址栏跳转到哪个网址会同步过去。<br />
        弹窗（alert / confirm / 离开确认）会同步你的「确定/取消」选择；
        如果某个窗口的弹窗没被关掉，点下面的「关闭所有弹窗」。
      </div>`, `
        <button class="btn" data-action="close-modal">关闭</button>
        <button class="btn" data-action="sync-dismiss">关闭所有弹窗</button>
        <button class="btn danger" data-action="sync-stop">停止同步</button>`);
    return;
  }

  if (running.length < 2) {
    const total = state.envs.length;
    toast(running.length === 0
      ? `当前没有运行中的环境（共 ${total} 个，都是空闲）——先勾选环境再点「批量启动」`
      : `当前只有 ${running.length} 个运行中，同步至少要 2 个`, true);
    return;
  }

  const masterOpts = running.map((e) => `<option value="${e.id}">${esc(e.name)}</option>`).join('');
  const firstId = running[0].id;
  const targetBoxes = running.map((e) => {
    const isMaster = e.id === firstId;
    return `
    <label style="display:flex;align-items:center;gap:8px;padding:5px 0;cursor:pointer${isMaster ? ';opacity:.45' : ''}">
      <input type="checkbox" class="sync-target" value="${e.id}" ${isMaster ? 'disabled' : 'checked'} style="width:auto" />
      ${esc(e.name)}${isMaster ? ' <span class="tag">主控</span>' : ''}
    </label>`;
  }).join('');

  openModal('同步操作', `
    <div class="field">
      <label>主控环境（你在它上面操作）</label>
      <select id="s-master">${masterOpts}</select>
    </div>
    <div class="field" style="margin-top:14px">
      <label>同步到（勾选的目标会跟着执行）</label>
      ${targetBoxes}
    </div>
    <div class="hint" style="margin-top:12px">
      全窗口同步：页面内容、地址栏回车跳转、新开标签、<b>工具栏/标签栏/菜单的点击</b>、
      模态弹窗的「确定/取消」都会复制到目标窗口。<br />
      仍不同步：地址栏里逐字输入的中间过程、拖动标签、文件选择框（各窗口要各自选）。
    </div>`, `
      <button class="btn" data-action="close-modal">取消</button>
      <button class="btn primary" data-action="sync-start">开始同步</button>`);
}

function batchOpenModal() {
  openModal('从平台批量开户', `
    <div class="form">
      <div class="field">
        <label>账号前缀</label>
        <input id="bo-prefix" placeholder="例如 sh" />
      </div>
      <div class="field">
        <label>环境分组</label>
        <input id="bo-group" value="平台账号" />
      </div>
      <div class="field">
        <label>开多少个环境</label>
        <input id="bo-count" type="number" value="1" min="1" max="500" />
        <div class="hint">编号自动接在账号前缀后面，例如前缀 sh、开 3 个 → sh1、sh2、sh3。</div>
      </div>
      <div class="field full">
        <label>统一密码（至少 8 位）</label>
        <input id="bo-pass" class="mono" value="test1234" placeholder="平台开户用的密码" />
      </div>
      <div class="field full">
        <label>邮箱（平台必填）</label>
        <input id="bo-email" class="mono" value="${esc((state.me && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(state.me.username)) ? state.me.username : '')}" placeholder="开户用的邮箱" />
        <div class="hint">整批账号共用这个邮箱，只作为账号资料，不用于登录（登录用账号名）。</div>
      </div>
      <div class="field">
        <label>代理分配（当前 ${state.proxies.length} 条）</label>
        <select id="bo-px">
          <option value="extract" ${state.extractHasKey ? 'selected' : ''}>自动从云枢提取（一个环境一条）</option>
          <option value="none" ${state.extractHasKey ? '' : 'selected'}>不分配（直连）</option>
          <option value="round_robin" ${state.proxies.length ? '' : 'disabled'}>用现有代理轮流分配</option>
        </select>
      </div>
      <div class="field">
        <label>提取国家（自动提取时用）</label>
        <input id="bo-cc" class="mono" value="us" placeholder="us / de / jp" maxlength="2" />
      </div>
      <div class="field">
        <label>IP 线路（自动提取时用）</label>
        <select id="bo-zone">
          <option value="upro" selected>udealproxy（住宅为主）</option>
          <option value="dc">Bright Data（机房为主）</option>
          <option value="">自动（按权重）</option>
        </select>
      </div>
      <div class="field full">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="bo-resi" checked style="width:auto" />
          只要住宅 IP（自动提取时过滤机房/云主机）
        </label>
      </div>
      <div class="field full">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="bo-align" checked style="width:auto" />
          按代理出口 IP 对齐语言和时区
        </label>
      </div>
      <div class="field full">
        <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
          <input type="checkbox" id="bo-autostart" checked style="width:auto" />
          开户后立即启动并排列窗口
        </label>
      </div>
    </div>
    <div class="hint" style="margin-top:12px">
      会调用平台「批量开户」接口，开成功后每个账号自动建一个环境（带账号、密码、登录页），
      单批最多 500 个。编号接着这个前缀已有的最大号往下排，不会和现有环境撞号。<br />
      系统画像会在 Windows 10 / 11 之间随机轮换；UA 跟随内核原生，版本号自动对齐当前主流 Chrome。
    </div>`, `
      <button class="btn" data-action="close-modal">取消</button>
      <button class="btn primary" data-action="bo-go">开户并建环境</button>`);
}

function fpModal(profile, problems) {
  const rows = [
    ['系统画像', profile.osLabel],
    ['Platform', profile.platform],
    ['Chrome 版本', profile.chromeVersion],
    ['UA 模式', profile.uaMode === 'spoof' ? '伪装' : '原生'],
    ['UA', profile.ua || '（跟随内核真实 UA）'],
    ['语言', profile.languages.join(', ')],
    ['时区', `${profile.timezone}（UTC${profile.tzOffset >= 0 ? '+' : ''}${profile.tzOffset / 60}）`],
    ['屏幕', `${profile.screen.width}×${profile.screen.height} @${profile.screen.dpr}x`],
    ['CPU / 内存', `${profile.hardware.cores} 核 / ${profile.hardware.memory} GB`],
    ['WebGL 厂商', profile.webgl.vendor],
    ['WebGL 渲染器', profile.webgl.renderer],
    ['字体集', profile.fonts.slice(0, 8).join(', ') + ' …'],
    ['Canvas 种子', String(profile.canvasSeed)],
    ['指纹种子', String(profile.seed)],
  ].map(([k, v]) => `<tr><th style="width:130px">${esc(k)}</th><td class="mono" style="font-size:12px">${esc(v)}</td></tr>`).join('');

  const warn = problems && problems.length
    ? `<div class="pill err" style="margin-bottom:12px">发现 ${problems.length} 处不一致：${esc(problems.join('；'))}</div>`
    : `<div class="pill run" style="margin-bottom:12px"><span class="dot"></span>一致性校验通过</div>`;

  openModal('指纹画像', `${warn}<div class="card"><table><tbody>${rows}</tbody></table></div>`, `
    <button class="btn" data-action="close-modal">关闭</button>`);
}

/* ============ 交互 ============ */
document.addEventListener('click', async (ev) => {
  const navBtn = ev.target.closest('#nav button');
  if (navBtn) {
    state.tab = navBtn.dataset.tab;
    render();
    if (state.tab === 'envs') refreshTranslateState();
    if (state.tab === 'audit') {
      state.audit = await api('/api/audit').catch(() => []);
      render();
    }
    if (state.tab === 'live') {
      try {
        state.live = await api('/api/fingerprints/live');
      } catch (e) {
        state.live = [];
        toast(e.message, true);
      }
      render();
    }
    return;
  }

  const el = ev.target.closest('[data-action]');
  // 点遮罩不关闭：只有右上角 × 和「取消 / 关闭」按钮才关，
  // 免得填了一半的表单被误触清空
  if (!el) return;
  const action = el.dataset.action;
  const id = el.dataset.id;

  try {
    if (action === 'close-modal') return closeModal();
    if (action === 'app-add') {
      const name = $('#ap-name').value.trim();
      const description = $('#ap-desc').value.trim();
      const code = $('#ap-code').value;
      if (!name) return toast('请填写脚本名称', true);
      if (!code.trim()) return toast('请填写脚本', true);
      await api('/api/apps', { method: 'POST', body: { name, description, code } });
      await loadAll(); render();
      return toast('已添加，重启环境后生效');
    }
    if (action === 'app-toggle') {
      const on = el.dataset.on === '1';
      await api(`/api/apps/${id}/toggle`, { method: 'POST', body: { enabled: !on } });
      await loadAll(); render();
      return toast(on ? '已关闭（重启环境后生效）' : '已启用（重启环境后生效）');
    }
    if (action === 'app-del') {
      if (!confirm('确定删除这个脚本？')) return;
      await api('/api/apps/' + id, { method: 'DELETE' });
      await loadAll(); render();
      return toast('已删除');
    }
    if (action === 'ext-store') {
      const v = $('#ext-store').value.trim();
      if (!v) return toast('请填写商店 ID 或链接', true);
      el.disabled = true;
      el.textContent = '下载中…';
      try {
        const r = await api('/api/extensions/store', { method: 'POST', body: { id: v } });
        await loadAll(); render();
        toast(r.message || '已安装');
      } finally {
        el.disabled = false;
        el.textContent = '安装';
      }
      return;
    }
    if (action === 'ext-upload') {
      const input = $('#ext-file');
      const f = input && input.files && input.files[0];
      if (!f) return toast('先选择 CRX / ZIP 文件', true);
      if (f.size > 60 * 1024 * 1024) return toast('文件太大（上限 60MB）', true);
      el.disabled = true;
      el.textContent = '上传中…';
      try {
        const data = await readFileBase64(f);
        const r = await api('/api/extensions/upload', { method: 'POST', body: { name: f.name, data } });
        await loadAll(); render();
        toast(r.message || '已安装');
      } finally {
        el.disabled = false;
        el.textContent = '上传并安装';
      }
      return;
    }
    if (action === 'ext-toggle') {
      const on = el.dataset.on === '1';
      await api(`/api/extensions/${id}/toggle`, { method: 'POST', body: { enabled: !on } });
      await loadAll(); render();
      return toast(on ? '已关闭（重启环境后生效）' : '已启用（重启环境后生效）');
    }
    if (action === 'ext-del') {
      if (!confirm('确定删除这个插件？（不影响已经打开的浏览器）')) return;
      await api('/api/extensions/' + id, { method: 'DELETE' });
      await loadAll(); render();
      return toast('已删除');
    }
    if (action === 'translate') {
      const on = state.translated.has(id);
      el.disabled = true;
      el.textContent = on ? '还原中…' : '翻译中…';
      try {
        const r = on
          ? await api(`/api/envs/${id}/translate/restore`, { method: 'POST', body: {} })
          : await api(`/api/envs/${id}/translate`, { method: 'POST', body: {} });
        if (on) state.translated.delete(id); else state.translated.add(id);
        toast(r.message || (on ? '已还原' : '已翻译'));
        render();
      } catch (e) {
        toast(e.message, true);
        el.disabled = false;
        el.textContent = on ? '原文' : '译';
      }
      return;
    }
    if (action === 'save-tr-domains') {
      await api('/api/settings', {
        method: 'PUT',
        body: {
          'translate.domains': $('#set-tr-domains').value.trim(),
        },
      });
      await loadAll(); render();
      return toast('已保存');
    }
    if (action === 'user-add') {
      const username = $('#us-name').value.trim();
      const password = $('#us-pass').value;
      const role = $('#us-role').value;
      if (!username || password.length < 6) return toast('用户名必填，密码至少 6 位', true);
      await api('/api/users', { method: 'POST', body: { username, password, role } });
      await loadAll(); render();
      return toast('已添加成员');
    }
    if (action === 'user-del') {
      if (!confirm(`确定删除成员「${el.dataset.name}」？`)) return;
      await api('/api/users/' + id, { method: 'DELETE' });
      await loadAll(); render();
      return toast('已删除');
    }
    if (action === 'user-pass') {
      const pw = prompt(`给「${el.dataset.name}」设置新密码（至少 6 位）`);
      if (!pw) return;
      if (pw.length < 6) return toast('密码至少 6 位', true);
      await api(`/api/users/${id}/password`, { method: 'POST', body: { password: pw } });
      return toast('密码已更新');
    }
    if (action === 'live-refresh') {
      el.disabled = true;
      el.textContent = '读取中…';
      try {
        state.live = await api('/api/fingerprints/live?fresh=1');
      } catch (e) {
        toast(e.message, true);
      }
      render();
      return;
    }
    if (action === 'refresh') { await loadAll(); render(); return toast('已刷新'); }

    if (action === 'new-env') return envModal(null);
    if (action === 'batch-open') {
      if (!state.me || !state.me.survey) {
        return toast('当前登录的是本机账号，请点左下角「退出」后用平台账号登录', true);
      }
      return batchOpenModal();
    }
    if (action === 'bo-go') {
      const body = {
        usernamePrefix: $('#bo-prefix').value.trim(),
        count: Number($('#bo-count').value),
        group_name: $('#bo-group').value.trim() || '平台账号',
        password: $('#bo-pass').value || 'test1234',
        email: $('#bo-email').value.trim(),
        proxy_mode: $('#bo-px').value,
        proxy_country: ($('#bo-cc') && $('#bo-cc').value.trim()) || 'us',
        proxy_zone: ($('#bo-zone') && $('#bo-zone').value) || '',
        residential: $('#bo-resi') ? $('#bo-resi').checked : true,
        align_geo: $('#bo-align').checked,
        auto_start: $('#bo-autostart').checked,
      };
      if (!body.usernamePrefix) return toast('请填写账号前缀', true);
      if (!(body.count >= 1)) return toast('请填写要开几个环境', true);
      el.disabled = true;
      el.textContent = '开户中…';
      try {
        const r = await api('/api/survey/batch-open', { method: 'POST', body });
        closeModal();
        await loadAll(); render();
        const fail = r.batch && r.batch.failedCount ? `，平台侧失败 ${r.batch.failedCount} 个` : '';
        const run = r.started ? `，已启动 ${r.started} 个` : '';
        const px = r.proxies_extracted ? `，自动提取 ${r.proxies_extracted} 条代理` : '';
        const why = failureReason(r.batch);
        const msg = `已开户并创建 ${r.count} 个环境${run}${px}${fail}`;
        if (why) return toast(msg + '：' + why, r.count === 0);
        return toast(msg, r.count === 0 && r.batch && r.batch.failedCount);
      } catch (e) {
        el.disabled = false;
        el.textContent = '开户并建环境';
        return toast(e.message, true);
      }
    }
    if (action === 'batch-new') return batchModal();
    if (action === 'tile') {
      el.disabled = true;
      const label = el.textContent;
      el.textContent = '排列中…';
      try {
        const r = await api('/api/windows/tile', { method: 'POST', body: {} });
        const okCount = r.results.filter((x) => x.ok).length;
        toast(`已排列 ${okCount} 个窗口（${r.cols} 列 × ${r.rows} 行，${r.screen.width}×${r.screen.height}）`);
      } catch (e) {
        toast(e.message, true);
      } finally {
        el.disabled = false;
        el.textContent = label;
      }
      return;
    }
    if (action === 'sync-open') return syncModal();
    if (action === 'sync-start') {
      const master = $('#s-master').value;
      const targets = [...document.querySelectorAll('.sync-target')].filter((c) => c.checked).map((c) => c.value);
      if (!targets.length) return toast('至少勾选一个同步目标', true);
      el.disabled = true;
      el.textContent = '连接中…';
      try {
        const r = await api('/api/sync/start', { method: 'POST', body: { master, targets } });
        closeModal();
        await loadAll(); render();
        return toast(`同步已开启：1 个主控 + ${r.targets.length} 个目标`);
      } catch (e) {
        el.disabled = false;
        el.textContent = '开始同步';
        return toast(e.message, true);
      }
    }
    if (action === 'sync-dismiss') {
      el.disabled = true;
      try {
        const r = await api('/api/sync/dismiss', { method: 'POST' });
        toast(`已关闭 ${r.closed} 个弹窗`);
      } catch (e) {
        toast(e.message, true);
      } finally {
        el.disabled = false;
      }
      await loadAll(); render();
      return;
    }
    if (action === 'sync-stop') {
      await api('/api/sync/stop', { method: 'POST' });
      closeModal();
      await loadAll(); render();
      return toast('同步已停止');
    }
    if (action === 'save-batch') {
      const body = {
        count: Number($('#b-count').value) || 1,
        name_prefix: $('#b-prefix').value.trim() || '环境-',
        start_index: Number($('#b-start').value) || 1,
        group_name: $('#b-group').value.trim() || '默认',
        os_mode: $('#b-osmode').value,
        os_family: $('#b-os').value,
        proxy_mode: $('#b-px').value,
        align_geo: $('#b-align').checked,
        ua_mode: $('#b-spoof').checked ? 'spoof' : 'native',
        homepage: $('#b-home').value.trim(),
        browser_kind: 'fpchromium',
      };
      el.disabled = true;
      el.textContent = '创建中…';
      const r = await api('/api/envs/batch', { method: 'POST', body });
      closeModal();
      await loadAll(); render();
      const w = r.warnings && r.warnings.length ? `（${r.warnings.length} 条地区提示）` : '';
      return toast(`已创建 ${r.count} 个环境${w}`);
    }
    if (action === 'sel') {
      if (el.checked) state.selected.add(id); else state.selected.delete(id);
      refreshSelBar();
      return;
    }
    if (action === 'sel-all') {
      if (el.checked) state.envs.forEach((e) => state.selected.add(e.id));
      else state.selected.clear();
      document.querySelectorAll('tbody input[type=checkbox]').forEach((c) => {
        c.checked = state.selected.has(c.dataset.id);
      });
      refreshSelBar();
      return;
    }
    if (action === 'sel-clear') {
      state.selected.clear();
      document.querySelectorAll('tbody input[type=checkbox]').forEach((c) => { c.checked = false; });
      refreshSelBar();
      return;
    }
    if (action === 'batch-start' || action === 'batch-stop') {
      const ids = [...state.selected];
      if (!ids.length) return;
      const isStart = action === 'batch-start';
      el.disabled = true;
      el.textContent = isStart ? '启动中…' : '停止中…';
      let okCount = 0;
      let failCount = 0;
      const queue = ids.slice();
      const worker = async () => {
        while (queue.length) {
          const eid = queue.shift();
          try {
            await api(`/api/envs/${eid}/${isStart ? 'start' : 'stop'}`, { method: 'POST' });
            okCount++;
          } catch { failCount++; }
        }
      };
      // 启动吃内存，限并发 2；停止可以快一点
      await Promise.all(Array.from({ length: isStart ? 2 : 4 }, worker));

      // 批量启动完成后自动排列窗口（设置里可关）
      let tiled = false;
      if (isStart && okCount > 0 && state.settings['ui.auto_tile'] !== false) {
        try {
          await new Promise((r) => setTimeout(r, 400));
          await api('/api/windows/tile', { method: 'POST', body: {} });
          tiled = true;
        } catch { /* 排列失败不影响启动结果 */ }
      }

      await loadAll(); render();
      const tail = tiled ? '，已自动排列窗口' : '';
      return toast(`${isStart ? '启动' : '停止'}完成：成功 ${okCount}${failCount ? `，失败 ${failCount}` : ''}${tail}`, failCount > 0);
    }
    if (action === 'batch-del') {
      const ids = [...state.selected];
      if (!ids.length) return;
      if (!confirm(`确定删除选中的 ${ids.length} 个环境？环境目录会一起删掉，绑定的代理（没被别的环境使用的）也会删掉，不可恢复。`)) return;
      let okCount = 0;
      let failCount = 0;
      let freed = 0;
      let pxCount = 0;
      for (const eid of ids) {
        try {
          const r = await api('/api/envs/' + eid, { method: 'DELETE' });
          if (r && r.freed_bytes) freed += r.freed_bytes;
          if (r && r.proxy_removed) pxCount++;
          state.selected.delete(eid);
          okCount++;
        } catch { failCount++; }
      }
      await loadAll(); render();
      const freedText = freed > 0 ? `，释放 ${(freed / 1048576).toFixed(0)} MB` : '';
      const pxText = pxCount > 0 ? `，删除 ${pxCount} 条代理` : '';
      return toast(`已删除 ${okCount} 个${freedText}${pxText}${failCount ? `，${failCount} 个在运行中无法删除` : ''}`, failCount > 0);
    }
    if (action === 'edit') {
      const env = state.envs.find((x) => x.id === id);
      return envModal(env);
    }
    if (action === 'save-env') {
      const body = {
        name: $('#f-name').value.trim(),
        group_name: $('#f-group').value.trim() || '默认',
        os_family: $('#f-os').value,
        ua_mode: $('#f-ua').value,
        browser_kind: 'fpchromium',
        proxy_id: $('#f-proxy').value || null,
        lang: $('#f-lang').value,
        timezone: $('#f-tz').value.trim() || 'Asia/Shanghai',
        width: Number($('#f-w').value) || 1536,
        height: Number($('#f-h').value) || 864,
        homepage: $('#f-home').value.trim(),
        note: $('#f-note').value.trim(),
        login_url: $('#f-lurl').value.trim(),
        login_user: $('#f-luser').value.trim(),
      };
      const pass = $('#f-lpass').value;
      if (pass) body.login_pass = pass;
      if (!body.name) return toast('请填写环境名称', true);
      if (id) await api('/api/envs/' + id, { method: 'PUT', body });
      else await api('/api/envs', { method: 'POST', body });
      closeModal();
      await loadAll(); render();
      return toast('已保存');
    }
    if (action === 'start') {
      el.disabled = true;
      el.textContent = '启动中…';
      try {
        await api(`/api/envs/${id}/start`, { method: 'POST' });
        toast('已启动');
      } finally {
        await loadAll(); render();
        refreshTranslateState();
      }
      return;
    }
    if (action === 'stop') {
      await api(`/api/envs/${id}/stop`, { method: 'POST' });
      state.translated.delete(id);
      await loadAll(); render();
      return toast('已停止');
    }
    if (action === 'dup') {
      await api(`/api/envs/${id}/duplicate`, { method: 'POST' });
      await loadAll(); render();
      return toast('已复制（新环境使用全新指纹）');
    }
    if (action === 'del') {
      if (!confirm('删除后环境目录会一起删掉，绑定在这条环境上的代理（如果没被别的环境使用）也会删掉，不可恢复。确定删除？')) return;
      const r = await api('/api/envs/' + id, { method: 'DELETE' });
      await loadAll(); render();
      const freed = r && r.freed_bytes ? `，释放 ${(r.freed_bytes / 1048576).toFixed(0)} MB` : '';
      const px = r && r.proxy_removed ? `，代理「${r.proxy_removed}」已删除` : '';
      if (r && r.warning) return toast(r.warning, true);
      return toast('已删除' + freed + px);
    }
    if (action === 'fp') {
      const d = await api(`/api/envs/${id}/fingerprint`);
      return fpModal(d.profile, d.problems);
    }

    if (action === 'proxy-key-save') {
      const key = ($('#px-key').value || '').trim();
      if (!key) return toast('请填写云枢 Key', true);
      try {
        await api('/api/proxies/key', { method: 'POST', body: { key } });
        await loadAll(); render();
        toast('Key 已保存到本账号');
      } catch (e) {
        toast(e.message, true);
      }
      return;
    }
    if (action === 'proxy-key-clear') {
      try {
        await api('/api/proxies/key', { method: 'POST', body: { key: '' } });
        await loadAll(); render();
        toast('已清除本账号的 Key');
      } catch (e) {
        toast(e.message, true);
      }
      return;
    }
    if (action === 'proxy-extract') {
      const keyEl = $('#px-key');
      const key = keyEl ? keyEl.value.trim() : '';
      const num = Number($('#px-num').value) || 10;
      const country = $('#px-cc').value.trim().toLowerCase();
      const zoneEl = $('#px-zone');
      const zone = zoneEl ? zoneEl.value : 'upro';
      const resiEl = $('#px-resi');
      const residential = resiEl ? resiEl.checked : true;
      el.disabled = true;
      el.textContent = residential ? '提取并检测中…' : '提取中…';
      try {
        const r = await api('/api/proxies/extract', { method: 'POST', body: { key, num, country, zone, residential } });
        state.extractError = '';
        await loadAll(); render();
        toast(r.message || ('已添加 ' + r.count + ' 条代理'));
      } catch (e) {
        // 错误留在页面上（toast 两秒就没了，看不清楚）
        state.extractError = e.message;
        await loadAll(); render();
        toast(e.message, true);
      }
      return;
    }
    if (action === 'add-proxy') {
      const url = $('#px-url').value.trim();
      const name = $('#px-name').value.trim() || '代理-' + (state.proxies.length + 1);
      if (!url) return toast('请填写代理地址', true);
      const p = await api('/api/proxies', { method: 'POST', body: { name, url } });
      await loadAll();
      try {
        await api(`/api/proxies/${p.id}/check`, { method: 'POST' });
        toast('已添加，检测通过');
      } catch (e) {
        toast('已添加，但检测失败：' + e.message, true);
      }
      await loadAll(); render();
      return;
    }
    if (action === 'check-proxy') {
      el.disabled = true; el.textContent = '检测中…';
      try {
        const r = await api(`/api/proxies/${id}/check`, { method: 'POST' });
        toast(`出口 IP ${r.exit_ip} · ${r.region || '未知地区'} · ${r.latency}ms`);
      } catch (e) {
        toast('检测失败：' + e.message, true);
      }
      await loadAll(); render();
      return;
    }
    if (action === 'del-proxy') {
      if (!confirm('确定删除该代理？')) return;
      await api('/api/proxies/' + id, { method: 'DELETE' });
      state.pxSel.delete(id);
      await loadAll(); render();
      return toast('已删除');
    }
    if (action === 'px-sel-clear') {
      state.pxSel.clear();
      render();
      return;
    }
    if (action === 'px-batch-del') {
      const ids = [...state.pxSel];
      if (!ids.length) return;
      if (!confirm('确定删除选中的 ' + ids.length + ' 条代理？绑定它们的环境会自动解绑。')) return;
      el.disabled = true;
      el.textContent = '删除中…';
      try {
        const r = await api('/api/proxies/batch-delete', { method: 'POST', body: { ids } });
        state.pxSel.clear();
        await loadAll(); render();
        toast(r.message || ('已删除 ' + r.deleted + ' 条'));
      } catch (e) {
        toast(e.message, true);
        el.disabled = false;
        el.textContent = '批量删除';
      }
      return;
    }
    if (action === 'save-survey') {
      await api('/api/settings', {
        method: 'PUT',
        body: {
          'survey.base': $('#set-survey-base').value.trim(),
          'survey.login_url': $('#set-survey-login').value.trim(),
          'auth.admins': ($('#set-admins') && $('#set-admins').value.trim()) || '',
        },
      });
      await loadAll(); render();
      return toast('已保存');
    }
    if (action === 'update-check') {
      el.disabled = true;
      el.textContent = '检查中…';
      const r = await checkUpdate(true);
      el.disabled = false;
      el.textContent = '更新';
      if (!r || !r.ok) return toast('检查失败：' + ((r && r.error) || '未知错误'), true);
      if (!r.hasUpdate) return toast('已经是最新版本 v' + r.current);
      // 有新版本：直接问要不要更新
      const note = r.notes ? '\n\n' + r.notes : '';
      const via = r.patch_size ? `\n\n本次只需下载约 ${(r.patch_size / 1048576).toFixed(1)}MB（增量包）` : '';
      if (!confirm('发现新版本 v' + r.latest + '（当前 v' + r.current + '）。' + note + via +
        '\n\n会关掉正在运行的环境，data/ 保留。现在更新？')) return;
      el.disabled = true;
      el.textContent = '准备下载…';
      const stopTrack = trackUpdateProgress(el);
      try {
        const up = await api('/api/update/fetch', { method: 'POST', body: { url: r.url, sha256: r.sha256, size: r.size } });
        stopTrack();
        toast(up.message || '已更新，正在重启…');
        waitForRestart(up.to);
      } catch (e) {
        stopTrack();
        el.disabled = false;
        el.textContent = '更新';
        toast(e.message, true);
      }
      return;
    }
    if (action === 'update-pick') {
      const f = document.getElementById('up-file');
      if (f) f.click();
      return;
    }
    if (action === 'update-apply') {
      const f = document.getElementById('up-file');
      const file = f && f.files && f.files[0];
      if (!file) return toast('先点「选择更新包」选一个 zip', true);
      if (!confirm('更新会覆盖程序文件并重启服务（data/ 保留），现在环境会被关掉。继续？')) return;
      el.disabled = true;
      el.textContent = '更新中…';
      try {
        const res = await fetch('/api/update/apply', {
          method: 'POST',
          headers: TOKEN ? { 'X-Token': TOKEN } : {},
          body: file,
        });
        const j = await res.json().catch(() => ({}));
        if (!res.ok || j.ok === false) throw new Error(j.error || ('更新失败 ' + res.status));
        toast(j.data.message || '已更新，正在重启…');
        waitForRestart(j.data.to);
      } catch (e) {
        toast(e.message, true);
        el.disabled = false;
        el.textContent = '开始更新';
      }
      return;
    }
    if (action === 'update-rollback') {
      if (!confirm('回滚到上一次更新前的文件？回滚后会自动重启。')) return;
      el.disabled = true;
      el.textContent = '回滚中…';
      try {
        const r = await api('/api/update/rollback', { method: 'POST', body: {} });
        toast(r.message || '已回滚，正在重启…');
        waitForRestart();
      } catch (e) {
        toast(e.message, true);
        el.disabled = false;
        el.textContent = '回滚上一版';
      }
      return;
    }
    if (action === 'save-exe') {
      await api('/api/settings', { method: 'PUT', body: { 'browser.exe': $('#set-exe').value.trim() } });
      await loadAll(); render();
      return toast('已保存');
    }
    if (action === 'align-proxy') {
      const pid = $('#f-proxy').value;
      if (!pid) return toast('请先选择代理', true);
      el.disabled = true; el.textContent = '查询中…';
      try {
        const r = await api(`/api/proxies/${pid}/check`, { method: 'POST' });
        if (r.geo_hint) {
          $('#f-tz').value = r.geo_hint[0];
          $('#f-lang').value = r.geo_hint[1];
          toast(`出口 ${r.exit_ip}，已对齐为 ${r.geo_hint[0]} / ${r.geo_hint[1]}`);
        } else {
          toast('已连通，但地区未识别，请手动填写时区', true);
        }
      } catch (e) {
        toast('检测失败：' + e.message, true);
      }
      el.disabled = false; el.textContent = '按 IP 对齐时区';
      return;
    }
  } catch (e) {
    toast(e.message, true);
  }
});

/* 下拉联动：选了「随机轮换」时，固定系统不生效 */
document.addEventListener('change', async (ev) => {
  const t = ev.target;
  if (!t) return;

  if (t.id === 'up-file') {
    const f = t.files && t.files[0];
    const el = document.getElementById('up-name');
    if (el) el.textContent = f ? f.name + '（' + (f.size / 1048576).toFixed(1) + ' MB）' : '未选择文件';
    return;
  }

  // 代理列表：单个勾选 / 全选
  if (t.dataset && t.dataset.px) {
    if (t.checked) state.pxSel.add(t.dataset.px);
    else state.pxSel.delete(t.dataset.px);
    updatePxBar();
    return;
  }
  if (t.id === 'px-all') {
    if (t.checked) for (const p of state.proxies) state.pxSel.add(p.id);
    else state.pxSel.clear();
    render();
    return;
  }

  // 设置页的开关：改了立刻存
  if (t.dataset && t.dataset.setting) {
    const key = t.dataset.setting;
    const val = t.type === 'checkbox' ? t.checked : t.value;
    state.settings[key] = val;
    try {
      await api('/api/settings', { method: 'PUT', body: { [key]: val } });
      toast('已保存');
    } catch (e) {
      toast(e.message, true);
    }
    return;
  }

  if (t.id === 'b-osmode') {
    const sel = document.getElementById('b-os');
    if (sel) sel.disabled = t.value !== 'fixed';
  }
  // 同步弹窗：主控不能同时作为目标
  if (t.id === 's-master') {
    const masterId = t.value;
    document.querySelectorAll('.sync-target').forEach((c) => {
      const isMaster = c.value === masterId;
      c.disabled = isMaster;
      if (isMaster) c.checked = false;
      const label = c.closest('label');
      if (label) label.style.opacity = isMaster ? '.45' : '1';
    });
  }
});

/* ============ 启动 ============ */
let pollTimer = null;

async function bootAfterLogin() {
  const who = document.getElementById('who');
  if (who) {
    const kind = state.me.survey ? '平台' : '本机';
    who.textContent = `${state.me.username}（${kind}${state.me.role === 'admin' ? ' · 管理员' : ''}）`;
  }
  const isAdmin = state.me.role === 'admin';
  const navUsers = document.getElementById('nav-users');
  if (navUsers) navUsers.style.display = isAdmin ? '' : 'none';
  // 设置页的东西全是全局的，服务端只让管理员写，页面对成员也不展示
  const navSettings = document.getElementById('nav-settings');
  if (navSettings) navSettings.style.display = isAdmin ? '' : 'none';

  await loadAll();
  render();
  refreshTranslateState();
  checkUpdate();          // 后台问一下版本服务器，有新版本会在顶部亮出来

  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    try {
      const [s, sy] = await Promise.all([
        api('/api/status'),
        api('/api/sync/status').catch(() => null),
      ]);
      // 服务端版本变了（升级了）就整页刷新，避免界面还在跑旧代码
      if (state.status && s.version && s.version !== state.status.version) {
        location.reload();
        return;
      }
      state.status = s;
      const svc = $('#svc');
      const running = s.running.length;
      svc.className = 'pill run';
      svc.innerHTML = `<span class="dot"></span>服务正常${running ? ' · ' + running + ' 个运行中' : ''}`;

      const runChanged = running !== state.envs.filter((e) => e.running).length;
      const syncChanged = !!sy && sy.on !== !!(state.sync && state.sync.on);
      if (runChanged || syncChanged) { await loadAll(); render(); }
    } catch (e) { /* 未登录或服务重启中，忽略 */ }
  }, 5000);
}

(async function boot() {
  const out = document.getElementById('logout');
  if (out) out.onclick = (e) => { e.preventDefault(); logout(); };

  try {
    state.me = await api('/api/auth/me');
  } catch (e) {
    state.me = null;
  }

  if (!state.me) {
    showLogin();
    return;
  }

  try {
    await bootAfterLogin();
  } catch (e) {
    $('#svc').className = 'pill err';
    $('#svc').textContent = '服务异常：' + e.message;
  }
})();

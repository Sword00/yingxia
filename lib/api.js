'use strict';
/**
 * HTTP 接口层
 * 1) /api/*      本工具自有接口（管理台用）
 * 2) /api/v1/*   兼容 AdsPower 的 Local API，现有脚本改个端口就能接
 */
const { db, DATA_DIR, envs, proxies, audit, settings, uid, users, sessions, apps, extensions } = require('./db');
const launcher = require('./launcher');
const fp = require('./fp');
const { checkProxy } = require('./proxy');
const proxyLib = require('./proxy');
const extStore = require('./extensions');
const translate = require('./translate');
const proxyExtract = require('./proxyextract');
const proxyauth = require('./proxyauth');
const windows = require('./windows');
const sync = require('./sync');
const survey = require('./survey');
const live = require('./live');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const updater = require('./updater');
const updateCheck = require('./updatecheck');
const http = require('http');
const https = require('https');

const VERSION = '0.12.13';

/* ---------------- 管理员账号 ---------------- */
// 管理员身份由「管理员账号名单」决定：名单里的用户名（平台账号）登录即管理员。
// 名单只存在本机设置里，代码里不带任何默认账号；名单为空且库里还没有管理员时，
// 第一个登录的账号自动接任管理员，免得新装的人进不了设置页。
function adminNames() {
  return String(settings.get('auth.admins', '') || '')
    .split(/[\s,;]+/).map((x) => x.trim().toLowerCase()).filter(Boolean);
}
function applyAdminRule(u) {
  if (!u) return u;
  const list = adminNames();
  if (list.length) {
    const want = list.includes(String(u.username).toLowerCase()) ? 'admin' : 'member';
    if (u.role !== want) {
      users.setRole(u.id, want);
      return users.getById(u.id);
    }
    return u;
  }
  if (u.role !== 'admin' && !users.list().some((x) => x.role === 'admin')) {
    users.setRole(u.id, 'admin');
    return users.getById(u.id);
  }
  return u;
}

/* ---------------- 路由表 ---------------- */
const routes = [];
function route(method, pattern, fn) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:([A-Za-z_]+)/g, (_, k) => {
    keys.push(k);
    return '([^/]+)';
  }) + '$');
  routes.push({ method, re, keys, fn });
}

/* ---------------- 工具 ---------------- */
function maskUrl(u) {
  const s = String(u || '');
  // user:pass@host:port 形式
  if (s.includes('://') || s.includes('@')) {
    return s.replace(/\/\/([^:@/]+):([^@/]+)@/, '//$1:***@').replace(/([^:@/\s]+):([^@/\s]+)@/, '$1:***@');
  }
  // host:port:user:pass 形式（云枢这类）——用户名里就是 Key，整段遮掉
  const parts = s.split(':');
  if (parts.length === 4) return parts[0] + ':' + parts[1] + ':***:***';
  return s;
}

function envOut(e) {
  const p = e.proxy_id ? proxies.get(e.proxy_id) : null;
  const st = launcher.status(e.id);
  const profile = fp.build(e);
  return {
    id: e.id,
    name: e.name,
    group_name: e.group_name,
    os_family: e.os_family,
    os_label: profile.osLabel,
    browser_kind: e.browser_kind,
    exe_path: e.exe_path,
    ua_mode: e.ua_mode,
    proxy_id: e.proxy_id,
    proxy: p ? {
      id: p.id, name: p.name, url: maskUrl(p.url),
      region: p.region, region_name: p.region_name || '', city: p.city || '',
      zip: p.zip || '', isp: p.isp || '', hosting: p.hosting === 1 ? true : (p.hosting === 0 ? false : null),
      health: p.health, exit_ip: p.exit_ip, checked_at: p.checked_at || null,
    } : null,
    lang: e.lang,
    timezone: e.timezone,
    width: e.width,
    height: e.height,
    homepage: e.homepage,
    note: e.note,
    seed: e.seed,
    login_url: e.login_url || '',
    login_user: e.login_user || '',
    has_login: !!(e.login_user && e.login_pass),
    cdp_port: e.cdp_port || null,
    external: !!e.cdp_port,
    status: st.running ? 'running' : 'idle',
    running: st.running,
    debug_port: st.debug_port || null,
    last_start_at: e.last_start_at,
    created_at: e.created_at,
    fingerprint: {
      platform: profile.platform,
      webgl: profile.webgl.renderer,
      cores: profile.hardware.cores,
      memory: profile.hardware.memory,
      screen: `${profile.screen.width}x${profile.screen.height}`,
    },
    problems: fp.lint(profile),
  };
}

function ok(res, data, extra = {}) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: true, data, ...extra }));
}
function fail(res, msg, code = 400) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ ok: false, error: msg }));
}
/** AdsPower 风格：HTTP 200 + code */
function ap(res, data, msg = 'success', code = 0) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify({ code, msg, data: data === undefined ? null : data }));
}

/* ---------------- 自有接口 ---------------- */
route('GET', '/api/status', ({ res }) => {
  ok(res, {
    version: VERSION,
    browsers: launcher.detectBrowsers(),
    default_exe: settings.get('browser.exe', ''),
    env_total: envs.list().length,
    running: launcher.listRunning(),
    node: process.version,
    data_dir: require('./db').DATA_DIR,
  });
});

route('GET', '/api/envs', ({ res }) => ok(res, envs.list().map(envOut)));

route('POST', '/api/envs', ({ res, body }) => {
  if (!body.name) return fail(res, '请填写环境名称');
  const e = envs.create(body);
  audit.add('create', e.id, { name: e.name });
  ok(res, envOut(e));
});

route('GET', '/api/envs/:id', ({ res, params }) => {
  const e = envs.get(params.id);
  if (!e) return fail(res, '环境不存在', 404);
  ok(res, envOut(e));
});

route('PUT', '/api/envs/:id', ({ res, params, body }) => {
  const e = envs.update(params.id, body);
  if (!e) return fail(res, '环境不存在', 404);
  audit.add('update', e.id, body);
  ok(res, envOut(e));
});

/**
 * 删环境时顺带清理它的专属代理。
 * 只有确认没有别的环境还在用这条，才真的删——多个环境共用一条代理时不删。
 * @returns {string} 删掉的代理名；没删返回空串
 */
function dropProxyIfUnused(proxyId, deletedEnvId) {
  if (!proxyId) return '';
  const users = envs.list().filter((e) => e.proxy_id === proxyId && e.id !== deletedEnvId);
  if (users.length) return '';
  const p = proxies.get(proxyId);
  if (!p) return '';
  try {
    proxies.remove(proxyId);
    return p.name || proxyId;
  } catch {
    return '';
  }
}

route('DELETE', '/api/envs/:id', ({ res, params }) => {
  const st = launcher.status(params.id);
  if (st.running) return fail(res, '环境正在运行，请先停止');
  const env = envs.get(params.id);
  // 先删磁盘再删记录：目录里几十 MB，留着会越积越多
  const files = launcher.removeEnvFiles(params.id);
  envs.remove(params.id);
  // 专属代理一并删掉：只在没有别的环境在用这条时才删
  const droppedProxy = dropProxyIfUnused(env && env.proxy_id, params.id);
  audit.add('delete', params.id, {
    freed_bytes: files.bytes, dir_removed: files.dir, proxy_removed: droppedProxy || '',
  });
  ok(res, {
    deleted: true, freed_bytes: files.bytes,
    proxy_removed: droppedProxy || '', warning: files.error || '',
  });
});

route('POST', '/api/envs/:id/duplicate', ({ res, params }) => {
  const e = envs.get(params.id);
  if (!e) return fail(res, '环境不存在', 404);
  const n = envs.create({
    ...e,
    id: undefined,
    seed: undefined, // 复制要换新指纹
    name: e.name + ' 副本',
  });
  audit.add('duplicate', n.id, { from: e.id });
  ok(res, envOut(n));
});

/** 批量创建环境：一次生成 N 个，可按代理轮流分配并对齐时区语言 */
route('POST', '/api/envs/batch', ({ res, body }) => {
  const count = Math.min(200, Math.max(1, Number(body.count) || 1));
  const prefix = String(body.name_prefix || '环境').trim();
  const startIndex = Math.max(1, Number(body.start_index) || 1);
  const group = String(body.group_name || '默认').trim() || '默认';
  const proxyMode = ['none', 'round_robin', 'one_each'].includes(body.proxy_mode) ? body.proxy_mode : 'none';
  const alignGeo = !!body.align_geo;
  const uaMode = body.ua_mode === 'spoof' ? 'spoof' : 'native';
  const browserKind = body.browser_kind || 'fpchromium';
  const osMode = body.os_mode || 'random';
  const osFixed = body.os_family || 'win11';
  const width = Number(body.width) || 1536;
  const height = Number(body.height) || 864;

  const OS_POOL = ['win11', 'win10', 'macos14'];
  const pxList = proxies.list();

  // 每条代理一个环境时，数量由代理决定
  const total = proxyMode === 'one_each' && pxList.length ? pxList.length : count;

  const created = [];
  const warnings = [];

  for (let i = 0; i < total; i++) {
    let proxy = null;
    if (proxyMode === 'round_robin' && pxList.length) proxy = pxList[i % pxList.length];
    if (proxyMode === 'one_each' && pxList.length) proxy = pxList[i];

    let lang = body.lang || 'zh-CN';
    let timezone = body.timezone || 'Asia/Shanghai';
    if (alignGeo && proxy && proxy.region) {
      const cc = String(proxy.region).split('/')[0].trim().toUpperCase();
      const hint = fp.GEO_HINT[cc];
      if (hint) {
        timezone = hint[0];
        lang = hint[1];
      } else if (cc) {
        warnings.push(`${proxy.name}: 未收录地区 ${cc}，用了默认时区`);
      }
    }

    const os = osMode === 'fixed' ? osFixed : OS_POOL[(i + startIndex) % OS_POOL.length];
    const name = prefix + String(startIndex + i).padStart(2, '0');

    const e = envs.create({
      name,
      group_name: group,
      os_family: os,
      browser_kind: browserKind,
      ua_mode: uaMode,
      proxy_id: proxy ? proxy.id : null,
      lang,
      timezone,
      width,
      height,
      homepage: body.homepage || '',
    });
    created.push(envOut(e));
  }

  audit.add('batch_create', null, { count: created.length, group, proxy_mode: proxyMode, align_geo: alignGeo });
  ok(res, { created, count: created.length, warnings });
});

route('POST', '/api/envs/:id/start', async ({ res, params }) => {
  try {
    const meta = await launcher.launch(params.id);
    ok(res, meta);
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('POST', '/api/envs/:id/stop', async ({ res, params }) => {
  ok(res, await launcher.stop(params.id));
});

/* 整页翻译（服务端驱动：CSP 站点也能用） */
route('POST', '/api/envs/:id/translate', async ({ res, params, body }) => {
  try {
    const mode = settings.get('translate.mode', 'replace') === 'replace' ? 'replace' : 'bilingual';
    const pages = await translate.translateEnv(params.id, {
      mode: body.mode || mode,
      force: !!body.force,
      targetId: body.targetId || '',
    });
    const okPages = pages.filter((p) => p.ok && p.nodes);
    const skipped = pages.filter((p) => p.ok && !p.nodes);
    const failed = pages.filter((p) => !p.ok);
    audit.add('translate', params.id, {
      pages: pages.length, nodes: okPages.reduce((s, p) => s + p.nodes, 0), mode,
    });
    const msg = okPages.length
      ? `已翻译 ${okPages.length} 个页面（${okPages.reduce((s, p) => s + p.nodes, 0)} 处）`
      : (skipped.length ? skipped[0].skipped || '没有需要翻译的内容' : '翻译失败：' + (failed[0] && failed[0].error));
    ok(res, { pages, message: msg });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('POST', '/api/envs/:id/translate/restore', async ({ res, params }) => {
  try {
    const r = await translate.restoreEnv(params.id);
    audit.add('translate_restore', params.id, r);
    ok(res, { ...r, message: r.removed || r.restored ? '已还原原文' : '没有找到译文' });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

/** 当前页有没有译文（界面用它决定按钮显示「译中文」还是「还原原文」） */
route('GET', '/api/envs/:id/translate/status', async ({ res, params }) => {
  try {
    ok(res, await translate.statusEnv(params.id));
  } catch (e) {
    ok(res, { running: true, translated: false, nodes: 0, pages: [], error: e.message });
  }
});

/**
 * 全局快捷键 Ctrl+Alt+A 的入口：翻译「当前窗口」所属的环境。
 * 启动器把前台窗口的 pid 发过来，这里反查它属于哪个环境（看进程命令行里的 profile 目录）。
 * 已经翻过就还原，做成一个开关。
 */
route('POST', '/api/translate/active', async ({ res, body }) => {
  const pid = Number(body.pid) || 0;
  const running = launcher.listRunning();
  if (!running.length) return fail(res, '没有运行中的环境', 400);

  let envId = '';
  if (pid) {
    try {
      const procs = launcher.chromeProcs();
      const hit = procs.find((p) => p.pid === pid);
      if (hit) {
        for (const r of running) {
          const dir = path.join(PROFILES_DIR, r.env_id);
          if (hit.cmd && hit.cmd.includes(dir)) { envId = r.env_id; break; }
        }
      }
    } catch { /* 匹配不到就走兜底 */ }
  }
  // 兜底：只有一个环境在跑，那就是它
  if (!envId && running.length === 1) envId = running[0].env_id;
  if (!envId) return fail(res, '没认出当前窗口属于哪个环境（请点到某个环境的浏览器窗口里再按快捷键）', 400);

  const env = envs.get(envId);
  try {
    const st = await translate.statusEnv(envId);
    if (st.translated) {
      const r = await translate.restoreEnv(envId);
      audit.add('translate_restore', envId, { by: 'hotkey', ...r });
      return ok(res, { env: env && env.name, action: 'restore', message: '已还原原文（' + (env && env.name) + '）' });
    }
    const pages = await translate.translateEnv(envId, { mode: settings.get('translate.mode', 'replace') });
    const done = pages.filter((p) => p.ok && p.nodes);
    audit.add('translate', envId, { by: 'hotkey', pages: pages.length, nodes: done.reduce((s, p) => s + p.nodes, 0) });
    const msg = done.length
      ? '已翻译 ' + done.reduce((s, p) => s + p.nodes, 0) + ' 处（' + (env && env.name) + '）'
      : ((pages.find((p) => p.ok && p.skipped) || {}).skipped || '没有需要翻译的内容');
    ok(res, { env: env && env.name, action: 'translate', message: msg });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('GET', '/api/envs/:id/fingerprint', ({ res, params }) => {
  const e = envs.get(params.id);
  if (!e) return fail(res, '环境不存在', 404);
  const profile = fp.build(e);
  ok(res, { profile, problems: fp.lint(profile) });
});

/* 代理 */
route('GET', '/api/proxies', ({ res }) => {
  ok(res, proxies.list().map((p) => ({
    ...p,
    url_masked: maskUrl(p.url),
    // 出口 IP 能保持多久（分钟）；null = 没有时长参数
    sticky_minutes: proxyLib.stickyMinutes(p.url),
    // 有 session 标记：同一会话固定到同一个出口
    session_pinned: proxyLib.sessionPinned(p.url),
  })));
});

route('POST', '/api/proxies', ({ res, body }) => {
  if (!body.url) return fail(res, '请填写代理地址');
  const p = proxies.create(body);
  audit.add('proxy_add', null, { id: p.id, url: maskUrl(p.url) });
  ok(res, { ...p, url_masked: maskUrl(p.url) });
});

route('DELETE', '/api/proxies/:id', ({ res, params }) => {
  proxies.remove(params.id);
  // 绑过这条代理的环境要把 proxy_id 清掉，否则会指向一个不存在的代理，
  // 启动时报「没有绑定代理」让人一头雾水
  try { db.prepare('UPDATE env SET proxy_id = NULL WHERE proxy_id = ?').run(params.id); } catch {}
  ok(res, { deleted: true });
});

/** 批量删除代理（界面勾选后用） */
route('POST', '/api/proxies/batch-delete', ({ res, body }) => {
  const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
  if (!ids.length) return fail(res, '没有选择代理');
  let deleted = 0;
  for (const id of ids) {
    if (!proxies.get(id)) continue;
    proxies.remove(id);
    try { db.prepare('UPDATE env SET proxy_id = NULL WHERE proxy_id = ?').run(id); } catch {}
    deleted++;
  }
  audit.add('proxy_batch_delete', null, { count: deleted });
  ok(res, { deleted, message: '已删除 ' + deleted + ' 条代理' });
});

route('POST', '/api/proxies/:id/check', async ({ res, params }) => {
  const p = proxies.get(params.id);
  if (!p) return fail(res, '代理不存在', 404);
  try {
    const r = await checkProxy(p.url);
    const region = r.region || '';
    const cc = (region.split('/')[0] || '').trim();
    const hint = fp.GEO_HINT[cc] || null;
    proxies.updateCheck(p.id, { ...r, health: 'ok' });
    ok(res, { ...r, geo_hint: hint });
  } catch (e) {
    proxies.updateCheck(p.id, { health: 'fail' });
    fail(res, e.message, 500);
  }
});

/** 当前账号有没有填过云枢 Key（每个账号各自一把） */
route('GET', '/api/proxies/extract/status', async ({ res, req }) => {
  const source = await proxyauth.hasKey(req.user);
  ok(res, { hasKey: !!source, source });
});

/** 保存当前账号的云枢 Key；传空字符串表示清除 */
route('POST', '/api/proxies/key', async ({ res, req, body }) => {
  if (!req.user) return fail(res, '未登录', 401);
  const key = String(body.key || '').trim();
  users.setProxyKey(req.user.id, key);
  audit.add(key ? 'proxy_key_set' : 'proxy_key_clear', null, { by: req.user.username });
  ok(res, { hasKey: !!key });
});

/* 从云枢提取代理：Key 按账号各自保存，谁登录就用谁的那把 */
route('POST', '/api/proxies/extract', async ({ res, req, body }) => {
  try {
    const typed = String(body.key || '').trim();
    // 谁填的都存到自己名下，下次不用再填
    if (typed && req.user) {
      users.setProxyKey(req.user.id, typed);
    }
    const picked = await proxyauth.resolveKey(req.user, typed);
    if (!picked.key) {
      return fail(res, '还没有云枢 Key：请在代理页填一次（每个账号各存各的）', 400);
    }
    // 默认只要住宅：机房 IP 会被问卷站直接拦，留着占地方
    const residential = body.residential !== false;
    const r = await proxyExtract.extractMany({
      key: picked.key,
      num: body.num,
      country: body.country,
      city: body.city,
      zone: body.zone,
      sticky: body.sticky,
      residential,
    });
    audit.add('proxy_extract', null, {
      count: r.count, dropped: r.dropped || 0, residential,
      country: String(body.country || 'us').toLowerCase(),
      city: String(body.city || ''),
      zone: String(body.zone === undefined ? proxyExtract.DEFAULT_ZONE : body.zone),
      sticky: Number(body.sticky) || 0,
      by: req.user && req.user.username, key_source: picked.source,
    });
    const droppedText = r.dropped ? `，已过滤 ${r.dropped} 条非住宅 IP` : '';
    ok(res, {
      count: r.count,
      dropped: r.dropped || 0,
      source: picked.source,
      message: r.count
        ? `已添加 ${r.count} 条云枢代理（每条一个独立会话）${droppedText}`
        : `提取到 ${r.dropped || 0} 条，但都是机房 IP 已过滤，没有可用的住宅 IP`,
      created: r.created.map((p) => ({ id: p.id, name: p.name, region: p.region, url_masked: maskUrl(p.url) })),
    });
  } catch (e) {
    // 失败也记一笔：界面上只会闪一下 toast，日志里能查到原因
    audit.add('proxy_extract_fail', null, { error: e.message, by: req.user && req.user.username });
    fail(res, e.message, 500);
  }
});

route('POST', '/api/proxies/check', async ({ res, body }) => {
  if (!body.url) return fail(res, '请填写代理地址');
  try {
    const r = await checkProxy(body.url);
    const cc = ((r.region || '').split('/')[0] || '').trim();
    ok(res, { ...r, geo_hint: fp.GEO_HINT[cc] || null });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

/** 这批全是撞号失败（一个都没开出来）才值得顺延重开；开出一部分就停手，免得重复开户 */
function isAllTaken(batch) {
  const errs = (batch && batch.errors) || [];
  if (!errs.length) return false;
  if (Number(batch.successCount || 0) > 0) return false;
  return errs.every((x) => /已被使用|已存在|already/i.test(String(x.reason || '')));
}

/**
 * 前缀后面该接第几号：本机环境名 + 平台上已用的号，取最大 +1。
 * 编号位数跟着最大号走（有 sh09 就续到 10 而不是 010）。
 */
function nextSerial(prefix, taken = new Set(), platformMax = 0) {
  const re = new RegExp('^' + prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\d+)$');
  let max = Number(platformMax) || 0;
  for (const e of envs.list()) {
    for (const s of [e.name, e.login_user]) {
      const m = re.exec(String(s || '').trim());
      if (m) max = Math.max(max, Number(m[1]));
    }
  }
  for (const n of taken) max = Math.max(max, Number(n) || 0);
  // 从 max+1 起，跳过已知被占的号
  let n = max + 1;
  while (taken.has(n)) n++;
  return n;
}

/** 开户时可轮换的系统画像 */
const OS_WINDOWS = ['win11', 'win10'];
const OS_CROSS = ['macos14', 'linux'];

/**
 * 随机挑一个系统画像。
 *
 * 默认只在 Windows 画像之间轮换：本机是 Windows，冒充 macOS/Linux 时
 * 字体只能跟着本机走，反而露出「系统是假的」这个更大的矛盾。
 * 本机真装好了 macOS 字体、且打开了 kernel.font_spoof_crossos，才把 mac/linux 也用上。
 * body.os_family 显式指定时不轮换。
 */
function pickOsFamily(body) {
  const want = String((body && body.os_family) || '').trim();
  if (want && want !== 'random') return want;
  const crossOk = settings.get('kernel.font_spoof_crossos', false) === true;
  const pool = crossOk ? [...OS_WINDOWS, ...OS_CROSS] : OS_WINDOWS;
  return pool[Math.floor(Math.random() * pool.length)];
}

/** 用平台账号调用 survey-hub 的批量开户，并把开出来的账号直接建成环境 */
route('POST', '/api/survey/batch-open', async ({ res, req, body }) => {
  if (!req.user) return fail(res, '未登录', 401);
  const cookie = users.getSurveyCookie(req.user.id);
  if (!cookie) {
    return fail(res, `当前登录的是本机账号「${req.user.username}」，请退出后用平台账号登录`, 400);
  }

  const prefix = String(body.usernamePrefix || '').trim();
  const count = Number(body.count);
  let startId = Number(body.startId);
  let endId = Number(body.endId);
  // 密码不给就用统一的默认值，省得每次都手填
  const password = String(body.password || '') || 'test1234';
  // 邮箱平台必填；没填就用登录账号（如果它本身是邮箱）
  const email = String(body.email ||
    (req.user && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(req.user.username) ? req.user.username : '')).trim();
  if (!prefix) return fail(res, '请填写账号前缀');

  if (count) {
    // 只填「开多少个」：编号接着这个前缀已有的最大号往下排，不会撞号。
    // 必须查平台——本机环境删过时只看本机会把号算小，开户必然撞车。
    if (!(count >= 1)) return fail(res, '数量不正确');
    if (count > 500) return fail(res, '单批最多 500 个');
    const platformMax = await survey.maxSerial(cookie, prefix).catch(() => 0);
    startId = nextSerial(prefix, new Set(), platformMax);
    endId = startId + count - 1;
  } else if (!(startId >= 1 && endId >= startId)) {
    return fail(res, '起止号不正确');
  }

  if (endId - startId + 1 > 500) return fail(res, '单批最多 500 个');
  if (password.length < 8) return fail(res, '密码至少 8 位');
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, '请填写有效邮箱');

  let batch;
  try {
    batch = await survey.createBatch(cookie, {
      usernamePrefix: prefix, startId, endId, password, email,
    });
  } catch (e) {
    return fail(res, '平台批量开户失败：' + e.message, 502);
  }

  // 本机环境删过、平台上账号还在时，按本机算出来的号会撞车。
  // 整批都撞号就往后顺延重开；已经开出一部分就停手，免得同一批重复开户。
  if (count) {
    const taken = new Set();
    for (let attempt = 0; attempt < 5 && isAllTaken(batch); attempt++) {
      for (const x of batch.errors || []) {
        const m = /(\d+)\s*$/.exec(String(x.userCode || ''));
        if (m) taken.add(Number(m[1]));
      }
      const nextStart = nextSerial(prefix, taken);
      try {
        const retry = await survey.createBatch(cookie, {
          usernamePrefix: prefix, startId: nextStart, endId: nextStart + count - 1, password, email,
        });
        batch = retry;
        startId = nextStart;
        endId = nextStart + count - 1;
      } catch (e) {
        break;
      }
    }
  }

  // 平台返回的是「失败清单」，没在里面的就是开成功的
  const failed = new Set((batch.errors || []).map((x) => String(x.userCode)));
  const loginUrl = survey.loginUrl();
  const group = String(body.group_name || '平台账号');
  const width = String(endId).length;   // 和平台生成规则保持一致
  const pxList = proxies.list();
  const proxyMode = ['none', 'round_robin', 'extract'].includes(body.proxy_mode) ? body.proxy_mode : 'none';
  const alignGeo = !!body.align_geo;
  const created = [];
  const warnings = [];

  // 自动从云枢提取代理：一个环境一条。放在开户之前——提不到代理就不开户，
  // 免得开出一堆没有代理的环境还要手工删。
  let extracted = [];
  // 开户默认走 udealproxy 线路；body.proxy_zone 可覆盖（空字符串=自动）
  const pxZone = body.proxy_zone === undefined || body.proxy_zone === null
    ? proxyExtract.DEFAULT_ZONE
    : String(body.proxy_zone).trim().toLowerCase();
  if (proxyMode === 'extract') {
    const need = endId - startId + 1;
    const cc = String(body.proxy_country || 'us').trim().toLowerCase();
    // 用当前登录账号自己那把 Key，没填就别开了
    const picked = await proxyauth.resolveKey(req.user, '');
    if (!picked.key) {
      return fail(res, '自动提取代理失败：本账号还没填云枢 Key（先去「代理」页填一次），没有开户，避免开出没有代理的环境', 400);
    }
    try {
      const r = await proxyExtract.extractMany({
        key: picked.key, num: need, country: cc, zone: pxZone,
        residential: body.residential !== false,
      });
      extracted = r.created;
    } catch (e) {
      return fail(res, '自动提取代理失败：' + e.message + '（没有开户，避免开出没有代理的环境）', 502);
    }
    if (!extracted.length) return fail(res, '自动提取代理失败：一条都没拿到（没有开户）', 502);
    if (extracted.length < need) {
      warnings.push('只提取到 ' + extracted.length + ' 条代理（需要 ' + need + ' 条），后面的环境将不带代理');
    }
  }

  let pxCursor = 0;
  for (let i = startId; i <= endId; i++) {
    const code = prefix + String(i).padStart(width, '0');
    if (failed.has(code)) continue;

    let proxy = null;
    if (proxyMode === 'round_robin' && pxList.length) proxy = pxList[(i - startId) % pxList.length];
    else if (proxyMode === 'extract') proxy = extracted[pxCursor++] || null;

    let lang = body.lang || 'zh-CN';
    let timezone = body.timezone || 'Asia/Shanghai';
    if (alignGeo && proxy && proxy.region) {
      const cc = String(proxy.region).split('/')[0].trim().toUpperCase();
      const hint = fp.GEO_HINT[cc];
      if (hint) { timezone = hint[0]; lang = hint[1]; }
      else if (cc) warnings.push(code + ': 未收录地区 ' + cc + '，用了默认时区');
    }

    const e = envs.create({
      name: code,
      group_name: group,
      browser_kind: 'fpchromium',
      login_url: loginUrl,
      login_user: code,
      login_pass: password,
      homepage: loginUrl,
      proxy_id: proxy ? proxy.id : null,
      lang,
      timezone,
      os_family: pickOsFamily(body),
      ua_mode: body.ua_mode === 'spoof' ? 'spoof' : 'native',
    });
    created.push(envOut(e));
  }

  audit.add('batch_open', null, {
    prefix, startId, endId, created: created.length, by: req.user.username,
    proxy_mode: proxyMode, proxy_zone: proxyMode === 'extract' ? (pxZone || 'auto') : '',
  });

  // 开户后直接启动（并发 2，避免一次开太多把内存打满）
  let started = 0;
  if (body.auto_start && created.length) {
    const queue = created.map((x) => x.id);
    const worker = async () => {
      while (queue.length) {
        const id = queue.shift();
        try { await launcher.launch(id); started++; } catch { /* 单个失败不影响其他 */ }
      }
    };
    await Promise.all([worker(), worker()]);
    if (started) { try { await windows.tile({}); } catch {} }
  }

  ok(res, { batch, created, count: created.length, started, warnings, proxies_extracted: extracted.length });
});

/* 窗口排列与同步操作 */
route('POST', '/api/windows/tile', async ({ res, body }) => {
  try {
    const r = await windows.tile(body || {});
    const okCount = r.results.filter((x) => x.ok).length;
    audit.add('tile', null, { count: okCount, cols: r.cols });
    ok(res, { ...r, message: '已排列 ' + okCount + ' 个窗口' });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('GET', '/api/sync/status', ({ res }) => ok(res, sync.status()));

/** 实时指纹：读正在运行的浏览器真正报出来的值 */
/* ---------------- 环境指纹页：当前出口（IP / 地区 / 邮编） ----------------
 * 页面运行在这个环境自己的浏览器里，但地理查询放在服务端做：
 *   1. 服务端能走「这条环境的代理」（和浏览器同一个出口，结果一致）；
 *   2. 不依赖第三方接口的 CORS（ipwho.is / ipapi.co 对机房 IP 会 429/403）；
 *   3. 查询结果顺手写回代理记录，代理列表里的地区/邮编也跟着保持最新。
 * 只返回地理信息，不含代理账号密码；同一代理 5 分钟内复用结果，避免批量开环境时打爆地理接口。
 */
const egressCache = new Map(); // proxyId -> { at, data }
const EGRESS_TTL = 5 * 60 * 1000;

function proxyGeoOut(p, extra = {}) {
  return {
    proxy: true,
    proxy_id: p.id,
    name: p.name,
    ip: p.exit_ip || '',
    cc: String(p.region || '').split('/')[0].trim(),
    region: p.region_name || '',
    city: p.city || '',
    zip: p.zip || '',
    isp: p.isp || '',
    hosting: p.hosting === 1,
    tz: '',
    checked_at: p.checked_at || null,
    ...extra,
  };
}

route('GET', '/api/fp/egress', async ({ res, query }) => {
  const key = String(query.env || query.id || '').trim();
  if (!key) return fail(res, '缺少 env 参数');
  const all = envs.list();
  const env = all.find((e) => e.id === key) || all.find((e) => e.name === key);
  if (!env) return fail(res, '环境不存在', 404);

  // 没有代理：按本机出口报（整机 VPN 的场景）
  if (!env.proxy_id) {
    const host = await launcher.hostEgress();
    return ok(res, {
      proxy: false,
      ip: (host && host.ip) || '',
      cc: (host && host.cc) || '',
      region: (host && host.region) || '',
      city: (host && host.city) || '',
      zip: (host && host.zip) || '',
      isp: (host && host.isp) || '',
      tz: (host && host.tz) || '',
      source: host ? 'live' : 'none',
      align_tz: settings.get('launch.align_tz', true) !== false,
    });
  }

  const p = proxies.get(env.proxy_id);
  if (!p) return ok(res, { proxy: false, source: 'none' });

  const cachedOut = proxyGeoOut(p, { source: 'cache' });
  const hit = egressCache.get(p.id);
  if (hit && Date.now() - hit.at < EGRESS_TTL) {
    return ok(res, { ...hit.data, source: 'cache' });
  }

  const alignTz = settings.get('launch.align_tz', true) !== false;

  try {
    // 页面打开时要快：给 5 秒；超时说明代理不通，立刻回缓存值
    const r = await checkProxy(p.url, { timeoutMs: 5000 });
    proxies.updateCheck(p.id, { ...r, health: 'ok' });
    const fresh = proxies.get(p.id);
    const data = proxyGeoOut(fresh, {
      tz: r.tz || '',
      latency: r.latency,
      source: 'live',
      checked_at: Date.now(),
      align_tz: alignTz,
    });
    egressCache.set(p.id, { at: Date.now(), data });
    ok(res, data);
  } catch (e) {
    // 查不到就回缓存值，并带上原因，页面会标成「未实时验证」
    ok(res, { ...cachedOut, error: e.message, align_tz: alignTz });
  }
});


route('GET', '/api/fingerprints/live', async ({ res, query }) => {
  try {
    const list = await live.snapshot(query.fresh === '1');
    ok(res, list);
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('POST', '/api/sync/start', async ({ res, body }) => {
  try {
    const r = await sync.start(body || {});
    audit.add('sync_start', body.master, { targets: r.targets });
    ok(res, r);
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('POST', '/api/sync/stop', async ({ res }) => {
  const r = await sync.stop();
  audit.add('sync_stop', null, {});
  ok(res, r);
});

route('POST', '/api/sync/dismiss', async ({ res }) => {
  const r = await sync.dismissDialogs();
  ok(res, r);
});

/** 一键切换同步：开着就停，没开就用「第一个运行中的环境」当主控、其余全同步 */
route('POST', '/api/sync/toggle', async ({ res }) => {
  const st = sync.status();
  if (st.on) {
    await sync.stop();
    audit.add('sync_stop', null, { via: 'hotkey' });
    return ok(res, { on: false, message: '同步已停止' });
  }
  const ids = launcher.listRunning().map((r) => r.env_id);
  if (ids.length < 2) {
    return fail(res, `当前只有 ${ids.length} 个环境在运行，同步至少要 2 个——先批量启动`, 400);
  }
  const r = await sync.start({ master: ids[0], targets: ids.slice(1) });
  audit.add('sync_start', ids[0], { targets: r.targets, via: 'hotkey' });
  ok(res, { ...r, message: '同步已开启：主控 ' + ids[0] + '，目标 ' + r.targets.length + ' 个' });
});

/* ---------------- 登录 / 用户 ---------------- */
function tokenOf(req) {
  const h = req.headers || {};
  const t = h['x-token'] || (h.authorization || '').replace(/^Bearer\s+/i, '');
  return t || '';
}

route('POST', '/api/auth/login', async ({ res, body }) => {
  const name = String(body.username || '').trim();
  const pw = String(body.password || '');
  if (!name || !pw) return fail(res, '请输入用户名和密码', 400);

  // 1) 本机账号优先
  const local = users.verify(name, pw);
  if (local) {
    const who = applyAdminRule(local);
    const token = sessions.create(who.id);
    audit.add('login', null, { username: who.username, source: 'local', role: who.role });
    return ok(res, {
      token,
      user: { id: who.id, username: who.username, role: who.role },
      source: 'local',
    });
  }

  // 2) 平台账号（survey-hub）单点登录
  try {
    const r = await survey.remoteLogin(name, pw);
    let u = users.getByName(name);
    if (!u) {
      // 建一个本地镜像账号：密码是随机的，只能走平台登录
      u = users.create({ username: name, password: crypto.randomBytes(18).toString('hex'), role: 'member' });
    }
    users.setSurveyCookie(u.id, r.cookie);
    u = applyAdminRule(u);
    const token = sessions.create(u.id);
    audit.add('login', null, { username: name, source: 'survey', role: u.role });
    return ok(res, {
      token,
      user: { id: u.id, username: u.username, role: u.role },
      source: 'survey',
    });
  } catch (e) {
    audit.add('login_fail', null, { username: name, error: e.message });
    return fail(res, '用户名或密码错误（本机账号与平台账号都登录失败）', 401);
  }
});

route('POST', '/api/auth/logout', ({ res, req }) => {
  sessions.remove(tokenOf(req));
  ok(res, { ok: true });
});

route('GET', '/api/auth/me', ({ res, req }) => {
  const u = req.user;
  if (!u) return ok(res, null);
  ok(res, {
    id: u.id,
    username: u.username,
    role: u.role,
    survey: !!users.getSurveyCookie(u.id),   // 是否用平台账号登录（能否调用批量开户）
  });
});

route('GET', '/api/users', ({ res, req }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  ok(res, users.list());
});

route('POST', '/api/users', ({ res, req, body }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  const name = String(body.username || '').trim();
  const pw = String(body.password || '');
  if (name.length < 2) return fail(res, '用户名至少 2 个字符');
  if (pw.length < 6) return fail(res, '密码至少 6 位');
  if (users.getByName(name)) return fail(res, '用户名已存在');
  const u = users.create({ username: name, password: pw, role: body.role === 'admin' ? 'admin' : 'member' });
  audit.add('user_create', null, { username: name, by: req.user.username });
  ok(res, { id: u.id, username: u.username, role: u.role });
});

route('DELETE', '/api/users/:id', ({ res, req, params }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  if (params.id === req.user.id) return fail(res, '不能删除当前登录的账号');
  users.remove(params.id);
  audit.add('user_delete', null, { id: params.id, by: req.user.username });
  ok(res, { deleted: true });
});

route('POST', '/api/users/:id/password', ({ res, req, params, body }) => {
  const self = req.user && req.user.id === params.id;
  const admin = req.user && req.user.role === 'admin';
  if (!self && !admin) return fail(res, '没有权限', 403);
  const pw = String(body.password || '');
  if (pw.length < 6) return fail(res, '密码至少 6 位');
  users.setPassword(params.id, pw);
  audit.add('password_change', null, { id: params.id, by: req.user ? req.user.username : '?' });
  ok(res, { ok: true });
});

/* ---------------- 应用中心 ---------------- */
route('GET', '/api/apps', ({ res }) => ok(res, apps.list()));

route('POST', '/api/apps', ({ res, req, body }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  if (!body.name) return fail(res, '请填写应用名称');
  const a = apps.create({
    name: body.name,
    description: body.description,
    code: body.code,
    enabled: body.enabled !== false,
  });
  audit.add('app_create', null, { name: a.name, by: req.user.username });
  ok(res, a);
});

route('POST', '/api/apps/:id/toggle', ({ res, body, params }) => {
  const a = apps.get(params.id);
  if (!a) return fail(res, '应用不存在', 404);
  apps.setEnabled(params.id, body.enabled !== false);
  ok(res, apps.get(params.id));
});

route('DELETE', '/api/apps/:id', ({ res, req, params }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  apps.remove(params.id);
  audit.add('app_delete', null, { id: params.id });
  ok(res, { deleted: true });
});

/* 插件（Chrome 扩展） */
route('GET', '/api/extensions', ({ res }) => ok(res, extStore.listOut()));

route('POST', '/api/extensions/store', async ({ res, req, body }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  const input = String(body.id || body.url || '').trim();
  if (!input) return fail(res, '请填写 Chrome 商店 ID 或链接');
  try {
    const row = await extStore.installFromStore(input);
    audit.add('ext_install', null, { name: row.name, from: 'store', store_id: row.store_id });
    ok(res, { ...row, message: '已安装「' + row.name + '」，重启环境后生效' });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('POST', '/api/extensions/upload', async ({ res, req, body }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  const raw = String(body.data || '');
  if (!raw) return fail(res, '没有收到文件内容');
  let buf;
  try { buf = Buffer.from(raw.replace(/^data:[^,]*,/, ''), 'base64'); } catch { return fail(res, '文件内容解码失败'); }
  if (buf.length < 512) return fail(res, '文件太小，不像扩展包');
  try {
    const row = extStore.installFromBuffer(buf, { source: 'upload', name: String(body.name || '').trim() });
    audit.add('ext_install', null, { name: row.name, from: 'upload', bytes: buf.length });
    ok(res, { ...row, message: '已安装「' + row.name + '」，重启环境后生效' });
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('POST', '/api/extensions/:id/toggle', ({ res, params, body }) => {
  const row = extStore.listOut().find((x) => x.id === params.id);
  if (!row) return fail(res, '插件不存在', 404);
  extensions.setEnabled(params.id, body.enabled !== false);
  audit.add('ext_toggle', null, { id: params.id, enabled: body.enabled !== false });
  ok(res, extStore.listOut().find((x) => x.id === params.id));
});

route('DELETE', '/api/extensions/:id', ({ res, req, params }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  const row = extStore.listOut().find((x) => x.id === params.id);
  if (!row) return fail(res, '插件不存在', 404);
  extStore.remove(params.id);
  audit.add('ext_remove', null, { name: row.name });
  ok(res, { deleted: true });
});

/* 审计与设置 */
route('GET', '/api/audit', ({ res, query }) => ok(res, audit.list(Number(query.limit) || 200)));

/* 设置：读的时候把机密项过滤掉（这些只在服务端用，前端不需要） */
const SECRET_SETTINGS = new Set(['secret.key', 'service.token', 'proxy.extract.key']);
function publicSettings() {
  const all = settings.all();
  for (const k of SECRET_SETTINGS) delete all[k];
  return all;
}

/* 软件更新：上传「影匣-vX.Y.Z-绿色版.zip」，覆盖程序文件后自动重启
 * 不要求管理员：服务是本机共用的，谁发现新版本都能直接升，升完一起重启 */
route('POST', '/api/update/apply', async ({ res, req }) => {
  if (!req.user) return fail(res, '请先登录', 401);
  const tmp = path.join(DATA_DIR, '_update-' + Date.now() + '.zip');
  try {
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(tmp);
      req.pipe(ws);
      ws.on('finish', resolve);
      ws.on('error', reject);
      req.on('error', reject);
    });
    if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) throw new Error('没收到更新包（文件太小）');
    await launcher.stopAll();          // 先把所有环境关掉，避免文件占用
    const r = updater.apply(tmp);
    audit.add('update', null, r, req.user.username);
    ok(res, { ...r, message: '已更新到 v' + r.to + '，正在重启…' });
    setTimeout(() => { try { fs.unlinkSync(tmp); } catch {} process.exit(0); }, 1000);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    fail(res, e.message, 500);
  }
});

/**
 * 给几个下载地址测速，返回按速度从快到慢排好的列表。
 * 每个源只拉开头一小段就断开，避免为了测速把整包下两遍。
 * 测不出速度的（连不上、超时）直接丢掉。
 */
function rankBySpeed(urls, opts = {}) {
  // 只拉 256KB 就够判断快慢；给足 10 秒，慢通道也能测出来而不是被当成失败
  const probeBytes = Number(opts.probeBytes) || 256 * 1024;
  const timeoutMs = Number(opts.timeoutMs) || 10000;

  function probeOne(targetUrl) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (r) => { if (!done) { done = true; resolve(r); } };
      const started = Date.now();

      const go = (target, redirects) => {
        let u;
        try { u = new URL(target); } catch { finish(null); return; }
        const m = u.protocol === 'https:' ? https : http;
        let rq;
        try {
          rq = m.request({
            hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
            path: u.pathname + u.search, method: 'GET',
            headers: { 'User-Agent': 'Mozilla/5.0 YingxiaWorkbench', Accept: '*/*', Range: 'bytes=0-' + (probeBytes - 1) },
          }, (rs) => {
            const st = rs.statusCode || 0;
            if (st >= 300 && st < 400 && rs.headers.location && redirects > 0) {
              rs.resume();
              go(new URL(rs.headers.location, target).toString(), redirects - 1);
              return;
            }
            if (st !== 200 && st !== 206) { rs.resume(); finish(null); return; }
            let got = 0;
            rs.on('data', (c) => {
              got += c.length;
              if (got >= probeBytes) {
                const sec = Math.max(0.05, (Date.now() - started) / 1000);
                try { rq.destroy(); } catch {}
                finish({ url: targetUrl, bytesPerSec: got / sec, ms: Date.now() - started });
              }
            });
            rs.on('end', () => {
              const sec = Math.max(0.05, (Date.now() - started) / 1000);
              finish(got > 0 ? { url: targetUrl, bytesPerSec: got / sec, ms: Date.now() - started } : null);
            });
            rs.on('error', () => finish(null));
          });
        } catch { finish(null); return; }
        rq.setTimeout(timeoutMs, () => { try { rq.destroy(); } catch {} finish(null); });
        rq.on('error', () => finish(null));
        rq.end();
      };

      go(targetUrl, 3);
      // 兜底：超时还没结论就当这个源不可用
      setTimeout(() => finish(null), timeoutMs + 1000);
    });
  }

  return Promise.all(urls.map(probeOne))
    .then((rs) => rs.filter(Boolean).sort((a, b) => b.bytesPerSec - a.bytesPerSec));
}

/** 更新下载进度：前端轮询这个来画百分比 */
const updateProgress = { active: false, got: 0, total: 0, phase: '', error: '' };

/** 从版本服务器下载更新包并应用（设置页「立即更新」走这个） */
route('POST', '/api/update/fetch', async ({ res, req, body }) => {
  if (!req.user) return fail(res, '请先登录', 401);
  const info = await updateCheck.check(true, VERSION);
  const want = String(body.sha256 || (info && info.sha256) || '').trim();

  // 优先用增量包：内核没变时它只有一两 MB，不用为改几行代码重下 220MB。
  // 增量包缺失/下载失败再退回全量包。
  const patchUrls = [];
  const pushPatch = (u) => {
    u = String(u || '').trim();
    if (/^https?:\/\//i.test(u) && !patchUrls.includes(u)) patchUrls.push(u);
  };
  if (info && info.patch_size > 0) {
    pushPatch(info.patch_url);
    for (const u of info.patch_urls || []) pushPatch(u);
  }
  const patchSha = String((info && info.patch_sha256) || '').trim();

  updateProgress.active = true;
  updateProgress.got = 0;
  updateProgress.total = patchUrls.length
    ? (Number(info.patch_size) || 0)
    : (Number((info && info.size) || body.size || 0) || 0);
  updateProgress.phase = 'downloading';
  updateProgress.error = '';
  updateProgress.via = patchUrls.length ? 'patch' : 'full';

  // 依次尝试：指定的地址 → 清单里的 url → 清单里的 urls（GitHub / 加速 / 自家镜像）
  const urls = [];
  const push = (u) => {
    u = String(u || '').trim();
    if (/^https?:\/\//i.test(u) && !urls.includes(u)) urls.push(u);
  };
  push(body.url);
  push(info && info.url);
  for (const u of (info && info.urls) || []) push(u);
  if (!urls.length && !patchUrls.length) return fail(res, '没有可用的更新包地址');

  /** 把一个地址下载到 dest，返回字节数 */
  function download(targetUrl, dest) {
    return new Promise((resolve, reject) => {
      const go = (target, redirects) => {
        const t = new URL(target);
        const m = t.protocol === 'https:' ? https : http;
        const rq = m.request({
          hostname: t.hostname, port: t.port || (t.protocol === 'https:' ? 443 : 80),
          path: t.pathname + t.search, method: 'GET',
          headers: { 'User-Agent': 'Mozilla/5.0 YingxiaWorkbench', Accept: '*/*' },
        }, (rs) => {
          const st = rs.statusCode || 0;
          if (st >= 300 && st < 400 && rs.headers.location && redirects > 0) {
            rs.resume();
            go(new URL(rs.headers.location, target).toString(), redirects - 1);
            return;
          }
          if (st !== 200) { rs.resume(); reject(new Error('HTTP ' + st)); return; }
          // 响应头的长度比清单准，优先用它
          const declared = Number(rs.headers['content-length'] || 0);
          if (declared > 0) updateProgress.total = declared;
          const ws = fs.createWriteStream(dest);
          let got = 0;
          rs.on('data', (c) => {
            got += c.length;
            updateProgress.got = got;
            if (got > 800 * 1024 * 1024) { rq.destroy(); ws.destroy(); reject(new Error('超过 800MB，拒绝')); }
          });
          rs.pipe(ws);
          ws.on('finish', () => resolve(got));
          ws.on('error', reject);
        });
        rq.setTimeout(900000, () => rq.destroy(new Error('下载超时')));
        rq.on('error', reject);
        rq.end();
      };
      go(targetUrl, 3);
    });
  }

  const tmp = path.join(DATA_DIR, '_update-dl-' + Date.now() + '.zip');
  const tried = [];
  try {
    let okSize = 0;

    /** 按顺序试一组地址，成功返回字节数，全失败返回 0 */
    async function tryList(list, sha, minBytes) {
      for (const u of list) {
        try {
          try { fs.unlinkSync(tmp); } catch {}
          updateProgress.got = 0;
          const size = await download(u, tmp);
          if (size < minBytes) throw new Error('文件太小（' + size + ' 字节）');
          if (sha) {
            const hash = crypto.createHash('sha256').update(fs.readFileSync(tmp)).digest('hex');
            if (hash.toLowerCase() !== sha.toLowerCase()) throw new Error('sha256 校验不一致');
          }
          return size;
        } catch (e) {
          tried.push(u.replace(/^https?:\/\//, '').split('/')[0] + '：' + e.message);
        }
      }
      return 0;
    }

    // 先下增量包（几 MB，秒级）；拿不到再退回全量包
    if (patchUrls.length) {
      updateProgress.total = Number(info.patch_size) || 0;
      const rankedPatch = await rankBySpeed(patchUrls);
      const patchOrder = rankedPatch.length ? rankedPatch.map((x) => x.url) : patchUrls;
      okSize = await tryList(patchOrder, patchSha, 1024);
      if (!okSize) {
        // 增量包不可用，退回全量
        updateProgress.via = 'full';
        updateProgress.total = Number((info && info.size) || 0) || 0;
        tried.push('增量包不可用，改用全量包');
      }
    }
    if (!okSize) {
      const ranked = await rankBySpeed(urls);
      const ordered = ranked.length ? ranked.map((x) => x.url) : urls;
      if (ranked.length) {
        const top = ranked[0];
        audit.add('update_probe', null, {
          picked: top.url.replace(/^https?:\/\//, '').split('/')[0],
          speed_kbps: Math.round(top.bytesPerSec / 1024),
          ranked: ranked.map((x) => x.url.replace(/^https?:\/\//, '').split('/')[0] + ':' + Math.round(x.bytesPerSec / 1024) + 'KB/s'),
        }, req.user.username);
      }
      updateProgress.phase = 'downloading';
      updateProgress.got = 0;
      okSize = await tryList(ordered, want, 1024 * 1024);
    }
    if (!okSize) throw new Error('所有下载地址都失败了（' + tried.join('；') + '）');

    updateProgress.phase = 'installing';
    await launcher.stopAll();
    const r = updater.apply(tmp);
    audit.add('update', null, { ...r, via: 'server' }, req.user.username);
    updateProgress.phase = 'done';
    updateProgress.active = false;
    ok(res, { ...r, message: '已更新到 v' + r.to + '，正在重启…' });
    setTimeout(() => { try { fs.unlinkSync(tmp); } catch {} process.exit(0); }, 1000);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    updateProgress.active = false;
    updateProgress.error = e.message;
    fail(res, e.message, 500);
  }
});

/** 更新下载进度（前端轮询画百分比） */
route('GET', '/api/update/progress', ({ res }) => {
  const total = Number(updateProgress.total) || 0;
  const got = Number(updateProgress.got) || 0;
  ok(res, {
    active: updateProgress.active,
    phase: updateProgress.phase,
    got,
    total,
    percent: total > 0 ? Math.min(100, Math.round((got / total) * 100)) : 0,
    error: updateProgress.error,
  });
});

/** 检查有没有新版本 */
route('GET', '/api/update/check', async ({ res, query }) => {
  ok(res, await updateCheck.check(query.force === '1', VERSION));
});

/** 回滚到上一次更新前的文件（更新后起不来的救急；同样不限管理员） */
route('POST', '/api/update/rollback', async ({ res, req }) => {
  if (!req.user) return fail(res, '请先登录', 401);
  try {
    await launcher.stopAll();
    const r = updater.rollback();
    audit.add('update_rollback', null, r, req.user.username);
    ok(res, { ...r, message: '已回滚 ' + r.restored + ' 个文件，正在重启…' });
    setTimeout(() => process.exit(0), 1000);
  } catch (e) {
    fail(res, e.message, 500);
  }
});

route('GET', '/api/settings', ({ res }) => ok(res, publicSettings()));

/* 写设置只给管理员：这里能改的都是全局生效的东西（管理员名单 / 浏览器程序路径 /
 * 代理强制开关 / 平台地址），普通成员随手一改既能提权也能把所有人带偏。
 * 机密项另外单独挡住，免得被普通请求覆盖掉。 */
route('PUT', '/api/settings', ({ res, req, body }) => {
  if (!req.user || req.user.role !== 'admin') return fail(res, '需要管理员权限', 403);
  const keys = Object.keys(body || {});
  const secret = keys.find((k) => SECRET_SETTINGS.has(k));
  if (secret) return fail(res, '不能通过这个接口修改：' + secret, 403);
  for (const k of keys) settings.set(k, body[k]);
  ok(res, publicSettings());
});

route('GET', '/api/meta', ({ res }) => ok(res, { os: fp.OS, lang: fp.LANG_MAP, geo: fp.GEO_HINT }));

/* ---------------- AdsPower 兼容接口 ---------------- */
function apEnv(e) {
  const st = launcher.status(e.id);
  return {
    id: e.id,
    name: e.name,
    group_id: e.group_name,
    platform: e.os_family,
    username: '',
    proxy: e.proxy_id || '',
    status: st.running ? 1 : 0,
    last_open_at: e.last_start_at ? String(e.last_start_at) : '',
    created_at: String(e.created_at),
  };
}

route('GET', '/api/v1/browser/start', async ({ res, query }) => {
  const id = query.user_id;
  if (!id) return ap(res, null, '缺少 user_id', -1);
  try {
    const meta = await launcher.launch(id);
    ap(res, {
      ws: meta.ws,
      debug_port: String(meta.debug_port),
      webdriver: meta.ws.selenium,
      puppeteer: meta.ws.puppeteer,
      selenium: meta.ws.selenium,
      env_id: id,
      pid: meta.pid,
    });
  } catch (e) {
    ap(res, null, e.message, -1);
  }
});

route('GET', '/api/v1/browser/stop', async ({ res, query }) => {
  const id = query.user_id;
  if (!id) return ap(res, null, '缺少 user_id', -1);
  await launcher.stop(id);
  ap(res, {});
});

route('GET', '/api/v1/browser/status', ({ res, query }) => {
  const st = launcher.status(query.user_id);
  ap(res, { status: st.running ? 1 : 0, ...st });
});

route('GET', '/api/v1/browser/list', ({ res, query }) => {
  const all = envs.list();
  const page = Math.max(1, Number(query.page) || 1);
  const size = Math.min(200, Number(query.page_size) || 50);
  const slice = all.slice((page - 1) * size, page * size);
  ap(res, { list: slice.map(apEnv), total: all.length, page, page_size: size });
});

route('GET', '/api/v1/browser/active', ({ res }) => {
  const ids = launcher.listRunning().map((r) => r.env_id);
  ap(res, ids.map((id) => {
    const e = envs.get(id);
    return e ? apEnv(e) : null;
  }).filter(Boolean));
});

route('POST', '/api/v1/browser/create', ({ res, body }) => {
  const e = envs.create({
    name: body.name || 'API 创建',
    os_family: body.os_family || 'win11',
    proxy_id: body.proxy_id || null,
    lang: body.lang || 'zh-CN',
    timezone: body.timezone || 'Asia/Shanghai',
  });
  audit.add('create', e.id, { via: 'api' });
  ap(res, apEnv(e));
});

route('POST', '/api/v1/browser/delete', ({ res, body }) => {
  const id = body.user_id;
  if (!id) return ap(res, null, '缺少 user_id', -1);
  if (launcher.status(id).running) return ap(res, null, '环境正在运行', -1);
  const env = envs.get(id);
  launcher.removeEnvFiles(id);
  envs.remove(id);
  dropProxyIfUnused(env && env.proxy_id, id);
  ap(res, {});
});

/* ---------------- 分发 ---------------- */
async function handle(req, res, pathname, query, body) {
  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(pathname);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    try {
      await r.fn({ req, res, params, query, body });
    } catch (e) {
      if (!res.headersSent) fail(res, e.message || String(e), 500);
      else { try { res.end(); } catch {} }
    }
    return true;
  }
  return false;
}

module.exports = { handle, VERSION };

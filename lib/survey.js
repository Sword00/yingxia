'use strict';
/**
 * survey-hub 平台对接
 * - 用平台账号登录本软件（单点登录）
 * - 调用平台的「批量开户」给环境分配账号密码
 */
const { settings } = require('./db');

function base() {
  // PB_SURVEY_BASE 只给本机调试 / 冒烟测试用；正常走设置里的 survey.base
  const env = String(process.env.PB_SURVEY_BASE || '').trim();
  const b = env || String(settings.get('survey.base', 'https://zyxinxi.com') || '');
  return b.replace(/\/+$/, '');
}
function loginUrl() {
  return settings.get('survey.login_url', base() + '/login');
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { message: text.slice(0, 200) }; }
}

/** 用平台账号登录，返回会话 Cookie */
async function remoteLogin(username, password) {
  const b = base();
  if (!b) throw new Error('没有配置平台地址');
  const res = await fetch(b + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15000),
  });
  const json = await readJson(res);
  if (!res.ok) throw new Error(json.message || ('平台登录失败 ' + res.status));

  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  // 登录会下发多个 Set-Cookie，其中可能有同名的空值（清 Cookie），
  // 必须按名字去重并保留最后一个非空值，否则服务端会取到空的那个。
  const jar = new Map();
  for (const c of raw) {
    const pair = String(c).split(';')[0];
    const i = pair.indexOf('=');
    if (i <= 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (v) jar.set(k, v);
    else jar.delete(k);
  }
  const cookie = [...jar].map(([k, v]) => k + '=' + v).join('; ');
  if (!cookie) throw new Error('平台登录成功但没拿到会话 Cookie');
  return { cookie, data: json.data || null };
}

/** 调用平台的批量开户 */
async function createBatch(cookie, payload) {
  const b = base();
  const res = await fetch(b + '/api/users/batches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(60000),
  });
  const json = await readJson(res);
  if (!res.ok) throw new Error(json.message || ('批量开户失败 ' + res.status));
  return json.data || {};
}

/**
 * 查平台上某个前缀已用到第几号。
 * 本机环境删过、平台上账号还在时，只看本机会把号算小，开户必然撞车。
 * 查不到就返回 0，由调用方退回只按本机算。
 */
async function maxSerial(cookie, prefix) {
  const b = base();
  const re = new RegExp('^' + String(prefix).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(\\d+)$');
  let max = 0;
  const pageSize = 200;
  for (let page = 1; page <= 20; page++) {
    let res;
    try {
      res = await fetch(b + '/api/users?search=' + encodeURIComponent(prefix) +
        '&pageSize=' + pageSize + '&page=' + page,
      { headers: { Cookie: cookie, Accept: 'application/json' }, signal: AbortSignal.timeout(20000) });
    } catch { break; }
    if (!res.ok) break;
    const j = await readJson(res);
    const rows = (j && j.data && (j.data.list || j.data.items || j.data)) || [];
    if (!Array.isArray(rows) || !rows.length) break;
    for (const x of rows) {
      const m = re.exec(String(x.user_code || x.username || '').trim());
      if (m) max = Math.max(max, Number(m[1]));
    }
    if (rows.length < pageSize) break;
  }
  return max;
}

/**
 * 平台下发云枢 Key：用平台账号的会话 Cookie 直接问平台（不要求管理员、不在本机保存）。
 * 平台没开这个接口就返回空字符串，调用方自己回退到「本机保存的 Key」。
 */
async function fetchProxyKey(cookie) {
  if (!cookie) return '';
  const res = await fetch(base() + '/api/integrations/proxy-key', {
    headers: { Cookie: cookie, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return '';
  const j = await readJson(res);
  const key = (j && j.data && (j.data.key || j.data.proxy_key)) || j.key || '';
  return typeof key === 'string' ? key.trim() : '';
}

module.exports = { base, loginUrl, remoteLogin, createBatch, maxSerial, fetchProxyKey };

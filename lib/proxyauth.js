'use strict';
/**
 * 云枢 Key 的取用顺序（不需要任何人在本机配一次）：
 *
 *   1. 本机管理员手动填过并保存的 Key（设置 → 代理页，留空不影响）
 *   2. 当前登录的是 survey-hub 平台账号 → 直接问平台要（平台按管理员配的那把 Key 下发）
 *   3. 平台没开这个接口 → 问营销站的 cdn.js 网关拿管理员的 Key
 *      （https://yx.zyxinxi.com/cdn.js?act=anon&c=…&f=…，没有 cdn.js 时这里静默跳过）
 *
 * 结论：只要用平台账号登录影匣，团队所有人、所有新电脑都能直接提取代理。
 */
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const os = require('os');

const { settings, users } = require('./db');
const survey = require('./survey');

const CDN_URL_DEFAULT = 'https://yx.zyxinxi.com/cdn.js';
const UA = 'Mozilla/5.0 YingxiaWorkbench';
const TTL_MS = 10 * 60 * 1000;   // 同一个账号 10 分钟内不重复问平台

/** cdn.js 网关地址（PB_CDN_URL 只给本机冒烟测试用） */
function cdnUrl() {
  return String(process.env.PB_CDN_URL || '').trim() || CDN_URL_DEFAULT;
}

/** 缓存：user_id → { key, at } */
const cache = new Map();

/** 本机指纹：机器唯一标识 + 用户名，换机就变，同一台机器稳定 */
function fingerprint() {
  let seed = '';
  try {
    const g = fs.readFileSync('/dev/machine-id', 'utf8');
    seed = g;
  } catch { /* Windows */ }
  if (!seed) seed = (process.env.COMPUTERNAME || os.hostname() || '') + '|' + (process.env.USERNAME || '');
  return crypto.createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

/** 本机保存的 Key */
function localKey() {
  return String(settings.get('proxy.extract.key', '') || '').trim();
}

/** 问市场营销站的 cdn.js 网关（没有就是空） */
function fromCdn(keySeed) {
  const url = `${cdnUrl()}?act=anon&c=${encodeURIComponent(keySeed || fingerprint())}&f=${encodeURIComponent(fingerprint())}`;
  return new Promise((resolve) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { headers: { 'User-Agent': UA }, timeout: 6000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode !== 200 || body.includes('CDN_JS_PLACEHOLDER')) return resolve('');
        // 网关返回的是一段 JS，里面带 key= 或 pk_ 开头的值
        const m = body.match(/(?:key["']?\s*[:=]\s*["'])([A-Za-z0-9_-]{8,64})/) || body.match(/\b(pk_[A-Za-z0-9_-]{8,64})\b/);
        resolve(m ? m[1] : '');
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(''));
    req.end();
  });
}

/**
 * 解析当前请求该用哪把 Key。
 * @param {object|null} user 当前登录用户（req.user）
 * @param {string} explicit 调用方显式传进来的（一次性，不保存）
 * @returns {Promise<{key:string, source:'local'|'survey'|'cdn'|'explicit'|''}>}
 */
async function resolveKey(user, explicit, { fresh = false } = {}) {
  const once = String(explicit || '').trim();
  if (once) return { key: once, source: 'explicit' };

  const local = localKey();
  if (local) return { key: local, source: 'local' };

  // 平台账号：拿它登录时存下的会话 Cookie 直接问平台
  if (user && user.id) {
    const hit = cache.get(user.id);
    if (!fresh && hit && Date.now() - hit.at < TTL_MS) return { key: hit.key, source: hit.source };
    let cookie = '';
    try { cookie = users.getSurveyCookie(user.id) || ''; } catch { cookie = ''; }
    if (cookie) {
      const k = await survey.fetchProxyKey(cookie).catch(() => '');
      if (k) {
        cache.set(user.id, { key: k, at: Date.now(), source: 'survey' });
        return { key: k, source: 'survey' };
      }
      // 平台接口没有 → 退到 cdn.js 网关（按本机指纹）
      const c = await fromCdn('');
      if (c) {
        cache.set(user.id, { key: c, at: Date.now(), source: 'cdn' });
        return { key: c, source: 'cdn' };
      }
    }
  }
  return { key: '', source: '' };
}

/** 有没有可用的 Key（界面据此决定按钮状态和提示文案） */
async function hasKey(user, opts) {
  const r = await resolveKey(user, '', opts);
  return r.key ? r.source : '';
}

/** 换 Key / 退出登录时清缓存 */
function clear(userId) {
  if (userId) cache.delete(userId);
  else cache.clear();
}

module.exports = { resolveKey, hasKey, clear, localKey, fingerprint, cdnUrl, CDN_URL_DEFAULT };

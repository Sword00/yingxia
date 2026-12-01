'use strict';
/**
 * 从「云枢」提取代理（https://ip.zyxinxi.com/docs）
 *
 * 它是个标准 HTTP 正向代理网关：
 *   网关      http://KEY:任意密码@ip.zyxinxi.com:18080
 *   指定国家  KEY-country-de
 *   固定会话  KEY-session-xxx（同一会话出口 IP 不变）
 *
 * 提取接口一次给多条「带独立会话」的连接串，正好是我们要的形态：
 *   GET /api/extract?key=KEY&num=10&country=us&format=txt
 *   → ip.zyxinxi.com:18080:KEY-country-us-session-a1b2c3d4:x
 * 这种 host:port:user:pass 我们的 parseProxy 直接认。
 */
const { settings, proxies } = require('./db');
const { parseProxy } = require('./proxy');
const http = require('http');
const https = require('https');

const DEFAULT_BASE = 'https://ip.zyxinxi.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

function base() {
  return String(settings.get('proxy.extract.base', DEFAULT_BASE) || DEFAULT_BASE).replace(/\/+$/, '');
}

/**
 * 用 node:http 发请求，而不是 fetch。
 * 原因：Node 的 fetch(undici) 收到 407 会直接抛 "fetch failed"，
 * 把「Key 无效」这条关键信息吞掉；http 模块能正常拿到状态码和响应体。
 */
function request(url, { timeoutMs = 20000, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'text/plain,*/*' },
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        resolve(request(next, { timeoutMs, redirects: redirects - 1 }));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）')));
    req.on('error', reject);
    req.end();
  });
}

/** 状态码 → 人话（文档里的 407/403/429/502/503） */
function statusText(code) {
  if (code === 407) return 'Key 无效或缺失（407）';
  if (code === 403) return 'Key 被停用或已过期（403），去控制台续费';
  if (code === 429) return '流量用尽或速率超限（429），买套餐或降低并发';
  if (code === 502) return '上游区域暂时不可用（502），稍后重试';
  if (code === 503) return '没有可用的上游配置（503），联系客服';
  return '提取失败：HTTP ' + code;
}

/**
 * @param {{key?:string, num?:number, country?:string, baseUrl?:string}} opts
 *        key 不传时，调用方应先经 lib/proxyauth.js 解析好（本机 → 平台 → 网关）
 * @returns {Promise<{count:number, created:object[], raw:number}>}
 */
async function extract(opts = {}) {
  const key = String(opts.key || settings.get('proxy.extract.key', '') || '').trim();
  if (!key) throw new Error('请先填写云枢的 Key（在 ip.zyxinxi.com 控制台里，形如一串字符）');

  const num = Math.max(1, Math.min(100, Number(opts.num) || 10));
  const cc = String(opts.country || '').trim().toLowerCase();
  if (cc && !/^[a-z]{2}$/.test(cc)) throw new Error('国家代码是两位字母，比如 us / de / jp');

  const url = `${opts.baseUrl || base()}/api/extract?key=${encodeURIComponent(key)}&num=${num}&format=txt` +
    (cc ? '&country=' + cc : '');

  let res;
  try {
    res = await request(url);
  } catch (e) {
    throw new Error('连不上提取接口：' + (e.message || '网络错误') + '（本机需要能访问 ip.zyxinxi.com）');
  }
  const text = res.body || '';
  if (res.status !== 200) throw new Error(statusText(res.status) + (text ? '：' + text.slice(0, 100) : ''));

  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length) throw new Error('没有提取到代理：' + text.slice(0, 120));

  const created = [];
  let i = 0;
  // 接着已有的编号往后排，避免多次提取都叫「云枢 US 01」
  const label = (cc || 'us').toUpperCase();
  const prefix = '云枢 ' + label + ' ';
  const used = proxies.list().filter((p) => String(p.name).startsWith(prefix)).length;
  for (const line of lines) {
    let parsed = null;
    try { parsed = parseProxy(line); } catch { parsed = null; }
    if (!parsed || !parsed.host || !parsed.port) continue;
    i++;
    const row = proxies.create({
      name: prefix + String(used + i).padStart(2, '0'),
      url: line,
      region: label,
    });
    created.push(row);
  }
  if (!created.length) {
    throw new Error('提取到的内容无法解析（第一行：' + lines[0].slice(0, 80) + '）');
  }
  return { count: created.length, created, raw: lines.length };
}

/**
 * 批量提取：接口单次最多 100 条，要更多就分批拉
 * @param {{num:number, country?:string}} opts
 */
async function extractMany(opts = {}) {
  const need = Math.max(1, Math.min(500, Number(opts.num) || 10));
  const country = String(opts.country || 'us').trim().toLowerCase();
  let all = [];
  let left = need;
  let rounds = 0;
  while (left > 0 && rounds < 6) {
    rounds++;
    const want = Math.min(100, left);
    const r = await extract({ num: want, country });
    all = all.concat(r.created);
    left -= r.count;
    if (r.count < want) break;   // 上游给不出更多了
  }
  return { created: all, count: all.length, need };
}

module.exports = { extract, extractMany, base, DEFAULT_BASE };

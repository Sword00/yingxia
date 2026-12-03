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
/**
 * 线路（zone）：同一条 Key 可以走不同 IP 线路。
 *   upro  udealproxy（默认，住宅比例相对高）
 *   dc    Bright Data（机房为主）
 *   空    不指定，网关按权重自动选
 */
const ZONES = [
  { id: 'upro', label: 'udealproxy（住宅为主）' },
  { id: 'dc', label: 'Bright Data（机房为主）' },
  { id: '', label: '自动（按权重）' },
];
const DEFAULT_ZONE = 'upro';

async function extract(opts = {}) {
  const key = String(opts.key || '').trim();
  if (!key) throw new Error('请先填写云枢的 Key（在 ip.zyxinxi.com 控制台里，形如一串字符）');

  const num = Math.max(1, Math.min(100, Number(opts.num) || 10));
  const cc = String(opts.country || '').trim().toLowerCase();
  if (cc && !/^[a-z]{2}$/.test(cc)) throw new Error('国家代码是两位字母，比如 us / de / jp');
  const city = String(opts.city || '').trim().toLowerCase();
  const zone = String(opts.zone === undefined ? settings.get('proxy.extract.zone', DEFAULT_ZONE) : opts.zone)
    .trim().toLowerCase();
  const sticky = Number(opts.sticky) || 0;

  // json 带 protocol 字段，比 txt 末尾那段 :socks5 标记可靠。
  // sticky 不是提取接口的参数，由 parseExtractBody 拼进用户名。
  const url = `${opts.baseUrl || base()}/api/extract?key=${encodeURIComponent(key)}&num=${num}&format=json` +
    (cc ? '&country=' + cc : '') +
    (city ? '&city=' + encodeURIComponent(city) : '') +
    (zone ? '&zone=' + encodeURIComponent(zone) : '');

  let res;
  try {
    res = await request(url);
  } catch (e) {
    throw new Error('连不上提取接口：' + (e.message || '网络错误') + '（本机需要能访问 ip.zyxinxi.com）');
  }
  const found = parseExtractBody(res.body || '', res.status, sticky);
  if (!found.length) throw new Error('没有提取到代理：' + String(res.body || '').slice(0, 120));

  const created = [];
  let i = 0;
  // 接着已有的编号往后排，避免多次提取都叫「云枢 US 01」
  const label = (cc || 'us').toUpperCase();
  const prefix = '云枢 ' + label + ' ';
  const used = proxies.list().filter((p) => String(p.name).startsWith(prefix)).length;
  for (const item of found) {
    i++;
    const row = proxies.create({
      name: prefix + String(used + i).padStart(2, '0'),
      url: item.url,
      region: label,
    });
    created.push(row);
  }
  return { count: created.length, created, raw: found.length };
}

/**
 * 把提取接口的返回统一成 [{ url }]。
 * 优先用 json（带 protocol 字段，不会把 socks5 认成 http）；
 * 拿不到 json 结构时按文本行解析，一样能认 hosts:port:user:pass[:socks5]。
 * @param {number} sticky 生效时给用户名补 -sticky-N（提取接口不认这个查询参数）
 */
function parseExtractBody(body, status, sticky = 0) {
  const text = String(body || '').trim();
  if (status !== 200) throw new Error(statusText(status) + (text ? '：' + text.slice(0, 100) : ''));

  // json 格式：{ data: [{ ip, port, username, password, protocol }] }
  if (text.startsWith('{')) {
    let j = null;
    try { j = JSON.parse(text); } catch { j = null; }
    const rows = j && Array.isArray(j.data) ? j.data : [];
    if (j && j.code !== undefined && Number(j.code) !== 0) {
      throw new Error('提取接口返回错误：' + (j.msg || j.code));
    }
    const out = [];
    for (const r of rows) {
      if (!r || !r.ip || !r.port) continue;
      const proto = String(r.protocol || 'http').toLowerCase().startsWith('socks') ? 'socks5' : 'http';
      let user = String(r.username || '');
      // 提取接口只认国家/城市/会话，粘住时长得自己拼进用户名
      if (sticky > 0 && !/-sticky-\d+/i.test(user)) user += '-sticky-' + sticky;
      const auth = `${encodeURIComponent(user)}:${encodeURIComponent(String(r.password || ''))}`;
      out.push({ url: `${proto}://${auth}@${r.ip}:${r.port}` });
    }
    if (out.length) return out;
  }

  const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const line of lines) {
    let parsed = null;
    try { parsed = parseProxy(line); } catch { parsed = null; }
    if (!parsed || !parsed.host || !parsed.port) continue;
    // 统一存成 URL，协议跟着服务商给的那段标记走
    let user = String(parsed.username || '');
    if (sticky > 0 && !/-sticky-\d+/i.test(user)) user += '-sticky-' + sticky;
    const auth = user || parsed.password
      ? `${encodeURIComponent(user)}:${encodeURIComponent(parsed.password || '')}@`
      : '';
    out.push({ url: `${parsed.protocol}://${auth}${parsed.host}:${parsed.port}` });
  }
  return out;
}

/**
 * 批量提取：接口单次最多 100 条，要更多就分批拉
 * @param {{key:string, num:number, country?:string, city?:string, zone?:string, sticky?:number}} opts
 */
async function extractMany(opts = {}) {
  const key = String(opts.key || '').trim();
  if (!key) throw new Error('请先填写云枢的 Key（在 ip.zyxinxi.com 控制台里，形如一串字符）');
  const need = Math.max(1, Math.min(500, Number(opts.num) || 10));
  const country = String(opts.country || 'us').trim().toLowerCase();
  const city = String(opts.city || '').trim().toLowerCase();
  // 没传 zone 就交给 extract 用默认线路（udealproxy）；
  // 传空字符串才是明确要「自动」
  const zone = opts.zone === undefined || opts.zone === null
    ? undefined
    : String(opts.zone).trim().toLowerCase();
  const sticky = Number(opts.sticky) || 0;
  let all = [];
  let left = need;
  let rounds = 0;
  while (left > 0 && rounds < 6) {
    rounds++;
    const want = Math.min(100, left);
    const r = await extract({ key, num: want, country, city, zone, sticky });
    all = all.concat(r.created);
    left -= r.count;
    if (r.count < want) break;   // 上游给不出更多了
  }
  return { created: all, count: all.length, need };
}

module.exports = { extract, extractMany, base, DEFAULT_BASE, ZONES, DEFAULT_ZONE };

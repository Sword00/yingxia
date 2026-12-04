'use strict';
/**
 * 代理转发层
 *
 * 为什么需要它：
 * 1. Chromium 命令行不支持「带账号密码的 SOCKS5」，只能连本地无认证端口；
 * 2. 直接把账密写进命令行，会被进程列表（任务管理器 / wmic）读走；
 * 3. 本地转发可以让 DNS 在代理端解析（domain 直传），天然不泄漏。
 *
 * 用法：startForwarder('socks5://user:pass@1.2.3.4:1080') -> { port: 51234 }
 *      浏览器加 --proxy-server=127.0.0.1:51234
 */

/**
 * 机房 ISP 关键词兜底。
 * ip-api 的 hosting 标记对部分小机房会漏判（实测 HostRoyale、QuickPacket、
 * The Constant Company 都报了 hosting=false），这些 IP 一样会被问卷站拦，
 * 所以按 ISP/ASN 名字再兜一层。
 */
const HOSTING_HINTS = [
  'hostroyale', 'quickpacket', 'constant company', 'vultr', 'digitalocean',
  'linode', 'ovh', 'hetzner', 'contabo', 'choopa', 'm247', 'psychz',
  'colocation', 'datacenter', 'data center', 'server', 'hosting', 'cloud',
  'amazon', 'google llc', 'microsoft', 'alibaba', 'tencent', 'leaseweb',
  'zscaler', 'akamai', 'fastly', 'cloudflare', 'oracle', 'equinix',
];

/** ISP/ASN 名称看起来像机房就返回 true */
function looksHosting(isp, asn) {
  const s = `${isp || ''} ${asn || ''}`.toLowerCase();
  if (!s.trim()) return false;
  return HOSTING_HINTS.some((h) => s.includes(h));
}
const net = require('net');
const http = require('http');

/* ---------- 解析代理串 ---------- */
function parseProxy(raw) {
  if (!raw) return null;
  let s = String(raw).trim();
  if (!s) return null;

  // 带协议：socks5://user:pass@host:port  |  http://host:port
  if (s.includes('://')) {
    const u = new URL(s);
    const proto = u.protocol.replace(':', '').toLowerCase();
    const isSocks = proto.startsWith('socks');
    return {
      protocol: isSocks ? 'socks5' : 'http',
      host: u.hostname,
      port: Number(u.port) || (isSocks ? 1080 : 8080),
      username: decodeURIComponent(u.username || ''),
      password: decodeURIComponent(u.password || ''),
    };
  }
  // 带 @ 但没协议：user:pass@host:port
  if (s.includes('@')) {
    const at = s.lastIndexOf('@');
    const cred = s.slice(0, at);
    const hp = s.slice(at + 1);
    const [host, port] = splitHostPort(hp);
    const ci = cred.indexOf(':');
    return {
      protocol: 'http', host, port: Number(port) || 8080,
      username: ci >= 0 ? cred.slice(0, ci) : cred,
      password: ci >= 0 ? cred.slice(ci + 1) : '',
    };
  }
  // 国内服务商常见：host:port:user:pass，云枢新格式末尾还会多一段协议标记
  // （host:port:user:pass:socks5），这段标记要剥掉再按四段解析
  let parts = s.split(':');
  let tail = '';
  if (parts.length === 5 && /^(socks5|socks5h|http|https)$/i.test(parts[4].trim())) {
    tail = parts[4].trim().toLowerCase();
    parts = parts.slice(0, 4);
  }
  if (parts.length === 4) {
    return {
      protocol: tail && tail.startsWith('socks') ? 'socks5' : 'http',
      host: parts[0], port: Number(parts[1]), username: parts[2], password: parts[3],
    };
  }
  if (parts.length === 2) {
    return { protocol: 'http', host: parts[0], port: Number(parts[1]), username: '', password: '' };
  }
  throw new Error('无法解析代理格式：' + raw + '（支持 http:// socks5:// host:port:user:pass）');
}

function splitHostPort(s) {
  if (s.startsWith('[')) { // IPv6
    const end = s.indexOf(']');
    return [s.slice(1, end), s.slice(end + 2)];
  }
  const i = s.lastIndexOf(':');
  return [s.slice(0, i), s.slice(i + 1)];
}

/* ---------- 带缓冲的读取器（握手用） ---------- */
class BufReader {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiter = null;
    this.err = null;
    this._onData = (d) => { this.buf = Buffer.concat([this.buf, d]); this._wake(); };
    this._onErr = (e) => { this.err = e; this._wake(); };
    this._onClose = () => { if (!this.err) this.err = new Error('上游连接已关闭'); this._wake(); };
    sock.on('data', this._onData);
    sock.on('error', this._onErr);
    sock.on('close', this._onClose);
  }
  _wake() { if (this.waiter) { const w = this.waiter; this.waiter = null; w(); } }
  async need(n) {
    while (this.buf.length < n) {
      if (this.err) throw this.err;
      await new Promise((r) => { this.waiter = r; });
    }
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  async until(delim) {
    for (;;) {
      const i = this.buf.indexOf(delim);
      if (i >= 0) {
        const out = this.buf.subarray(0, i + delim.length);
        this.buf = this.buf.subarray(i + delim.length);
        return out;
      }
      if (this.err) throw this.err;
      if (this.buf.length > 65536) throw new Error('代理握手响应过长');
      await new Promise((r) => { this.waiter = r; });
    }
  }
  /** 摘掉监听，把没消费完的字节交还调用方 */
  detach() {
    this.sock.removeListener('data', this._onData);
    this.sock.removeListener('error', this._onErr);
    this.sock.removeListener('close', this._onClose);
    const rest = this.buf;
    this.buf = Buffer.alloc(0);
    return rest;
  }
}

/* ---------- SOCKS5 ---------- */
function socks5Connect(up, host, port, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: up.host, port: up.port });
    sock.setNoDelay(true);
    const timer = setTimeout(() => sock.destroy(new Error('SOCKS5 连接超时')), timeoutMs);
    const fail = (e) => { clearTimeout(timer); sock.destroy(); reject(e); };

    sock.once('error', fail);
    sock.once('connect', async () => {
      sock.removeListener('error', fail);
      const r = new BufReader(sock);
      try {
        const methods = up.username ? [0x00, 0x02] : [0x00];
        sock.write(Buffer.from([0x05, methods.length, ...methods]));
        const sel = await r.need(2);
        if (sel[0] !== 0x05) throw new Error('SOCKS5 版本不匹配');

        if (sel[1] === 0x02) {
          const u = Buffer.from(up.username || '', 'utf8');
          const p = Buffer.from(up.password || '', 'utf8');
          sock.write(Buffer.concat([Buffer.from([0x01, u.length]), u, Buffer.from([p.length]), p]));
          const ar = await r.need(2);
          if (ar[1] !== 0x00) throw new Error('SOCKS5 认证失败（账号或密码错误）');
        } else if (sel[1] !== 0x00) {
          throw new Error('SOCKS5 代理不接受当前认证方式');
        }

        // CONNECT，域名交给代理端解析（防 DNS 泄漏）
        const hb = Buffer.from(host, 'utf8');
        sock.write(Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x03, hb.length]), hb,
          Buffer.from([(port >> 8) & 0xff, port & 0xff]),
        ]));
        const rep = await r.need(4);
        if (rep[1] !== 0x00) throw new Error('SOCKS5 连接目标失败，code=' + rep[1]);
        const atyp = rep[3];
        let skip;
        if (atyp === 0x01) skip = 4;
        else if (atyp === 0x04) skip = 16;
        else skip = (await r.need(1))[0];
        await r.need(skip + 2);

        const rest = r.detach();
        if (rest.length) sock.unshift(rest);
        clearTimeout(timer);
        resolve(sock);
      } catch (e) {
        fail(e);
      }
    });
  });
}

/* ---------- HTTP 代理（CONNECT 隧道） ---------- */
function httpConnect(up, host, port, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: up.host, port: up.port });
    sock.setNoDelay(true);
    const timer = setTimeout(() => sock.destroy(new Error('HTTP 代理连接超时')), timeoutMs);
    const fail = (e) => { clearTimeout(timer); sock.destroy(); reject(e); };

    sock.once('error', fail);
    sock.once('connect', async () => {
      sock.removeListener('error', fail);
      const r = new BufReader(sock);
      try {
        const auth = up.username
          ? 'Proxy-Authorization: Basic ' +
            Buffer.from(`${up.username}:${up.password}`).toString('base64') + '\r\n'
          : '';
        sock.write(
          `CONNECT ${host}:${port} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          auth +
          `Proxy-Connection: keep-alive\r\n\r\n`
        );
        const head = (await r.until(Buffer.from('\r\n\r\n'))).toString('latin1');
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(head);
        if (!m) throw new Error('HTTP 代理返回了非法响应');
        if (m[1] !== '200') {
          throw new Error('HTTP 代理拒绝隧道，状态 ' + m[1] +
            (m[1] === '407' ? '（代理需要认证）' : ''));
        }
        const rest = r.detach();
        if (rest.length) sock.unshift(rest);
        clearTimeout(timer);
        resolve(sock);
      } catch (e) {
        fail(e);
      }
    });
  });
}

/* ---------- 统一入口 ---------- */
async function openTunnel(up, host, port) {
  if (!up) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      s.setNoDelay(true);
      s.once('connect', () => resolve(s));
      s.once('error', reject);
    });
  }
  return up.protocol === 'socks5' ? socks5Connect(up, host, port) : httpConnect(up, host, port);
}

/**
 * 启动本地 HTTP 代理（Chrome 用 --proxy-server=127.0.0.1:port 指向它）
 * proxyRaw 为空 = 直连模式（同样会起一个本地端口，方便统一处理）
 */
async function startForwarder(proxyRaw) {
  const up = parseProxy(proxyRaw);
  let conns = 0;

  const server = net.createServer((client) => {
    conns++;
    client.on('close', () => { conns--; });
    client.setNoDelay(true);
    client.setTimeout(30000, () => client.destroy());

    const r = new BufReader(client);
    (async () => {
      const headBuf = await r.until(Buffer.from('\r\n\r\n'));
      client.setTimeout(0);
      const head = headBuf.toString('latin1');
      const lines = head.split('\r\n');
      const m = /^([A-Z]+)\s+(\S+)\s+HTTP\/1\.[01]$/.exec(lines[0]);
      if (!m) throw new Error('非法请求行');
      const method = m[1];
      const target = m[2];

      let host;
      let port;
      if (method === 'CONNECT') {
        const hp = splitHostPort(target);
        host = hp[0];
        port = Number(hp[1]) || 443;
      } else {
        const u = new URL(target);
        host = u.hostname;
        port = Number(u.port) || 80;
      }

      const remote = await openTunnel(up, host, port);
      const rest = r.detach();
      remote.setNoDelay(true);

      if (method === 'CONNECT') {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (rest.length) remote.write(rest);
      } else {
        // 绝对地址改写为 origin-form，其余头原样透传
        const u = new URL(target);
        const restHeaders = lines.slice(1).filter((l) => l && !/^proxy-connection:/i.test(l));
        const rebuilt = [`${method} ${u.pathname}${u.search} HTTP/1.1`, ...restHeaders, '', ''].join('\r\n');
        remote.write(Buffer.concat([Buffer.from(rebuilt, 'latin1'), rest]));
      }

      const kill = () => { try { remote.destroy(); } catch {} try { client.destroy(); } catch {} };
      remote.on('error', kill);
      client.on('error', kill);
      client.on('close', kill);
      remote.on('close', kill);
      remote.pipe(client);
      client.pipe(remote);
    })().catch(() => {
      try {
        if (client.writable) client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
      } catch {}
      try { client.destroy(); } catch {}
    });
  });

  server.on('clientError', (e, sock) => { try { sock.destroy(); } catch {} });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const port = server.address().port;
  return {
    port,
    upstream: up,
    get conns() { return conns; },
    close() { try { server.close(); } catch {} },
  };
}

/* ---------- 通过转发器发一个 HTTP 请求（健康检查用） ---------- */
function httpViaProxy(proxyPort, url, timeoutMs = 12000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { Host: new URL(url).host, Connection: 'close' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body }));
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error('代理检测超时')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * 检测代理：返回出口 IP / 地区 / 邮编 / ISP / 是否机房 / 延迟
 *
 * 为什么要邮编和 ISP：环境指纹页要把「当前出口」显示给人看，
 * 而判断这条代理能不能用（住宅 / 机房、地区对不对）靠的就是这几个字段。
 */
async function checkProxy(proxyRaw, opts = {}) {
  const T = Number(opts.timeoutMs) || 6000;
  const fwd = await startForwarder(proxyRaw);
  const t0 = Date.now();
  try {
    let geo = null;
    // 超时说明代理本身不通（黑洞 IP），没必要再挨个试备用源，直接失败让调用方走缓存
    let timeoutErr = null;

    // 主源 ip-api：免费版只支持 http，但字段最全（地区全称 / 城市 / 邮编 / ISP / hosting 标记）
    try {
      const r = await httpViaProxy(fwd.port,
        'http://ip-api.com/json/?fields=status,country,countryCode,regionName,city,zip,isp,org,as,query,proxy,hosting,timezone', T);
      const j = JSON.parse(r.body);
      if (j && j.status === 'success' && j.query) {
        const ispName = j.isp || j.org || '';
        geo = {
          exit_ip: j.query,
          region: [j.countryCode, j.city || j.regionName].filter(Boolean).join(' / '),
          region_name: j.regionName || '',
          city: j.city || '',
          zip: j.zip || '',
          isp: ispName,
          asn: j.as || '',
          tz: j.timezone || '',
          // ip-api 漏判的小机房靠 ISP 名字兜底
          hosting: !!(j.hosting || j.proxy || looksHosting(ispName, j.as)),
        };
      }
    } catch (e) {
      if (/超时/.test(e.message || '')) timeoutErr = e;
    }

    // 备用 ipinfo.io：同样走 http，有 postal / org，但没有机房标记
    if (!geo && !timeoutErr) {
      try {
        const r = await httpViaProxy(fwd.port, 'http://ipinfo.io/json', T);
        const j = JSON.parse(r.body);
        if (j && j.ip) {
          geo = {
            exit_ip: j.ip,
            region: [j.country, j.city].filter(Boolean).join(' / '),
            region_name: j.region || '',
            city: j.city || '',
            zip: j.postal || '',
            isp: j.org || '',
            tz: j.timezone || '',
            hosting: undefined,
          };
        }
      } catch (e) {
        if (/超时/.test(e.message || '')) timeoutErr = e;
      }
    }

    if (timeoutErr) throw timeoutErr;

    // 最后兜底：只要 IP（地区留空，界面会显示「未知」）
    if (!geo || !geo.exit_ip) {
      const r = await httpViaProxy(fwd.port, 'http://ifconfig.me/ip', T);
      const ip = (r.body || '').trim();
      if (!ip) throw new Error('未能获取出口 IP');
      geo = { exit_ip: ip, region: '', region_name: '', city: '', zip: '', isp: '', tz: '', hosting: undefined };
    }

    return { ok: true, ...geo, latency: Date.now() - t0 };
  } finally {
    fwd.close();
  }
}

/**
 * 这条代理能把同一个出口 IP 保持多久（分钟）。null = 每次请求都换。
 *
 * 问卷类站点会校验「开始答题的 IP」和「提交返回的 IP」是否一致，
 * 中途换 IP 直接判「返回IP不匹配」作废。不同服务商的写法：
 *   udealproxy / IPIDEA  -session-xxx-sessTime-30
 *   ipipbright           _life-5_session-xxx
 *   云枢                  -sticky-10（10 分钟内自动粘住）
 * 只有 session 没有时长参数的，实测仍会换 IP，所以必须看到时长才算数。
 */
function stickyMinutes(raw) {
  let p;
  try { p = parseProxy(raw); } catch { return null; }
  if (!p) return null;
  const u = String(p.username || '');

  // 云枢的 sticky-N：服务端按 Key+客户端 IP 自己派生会话，单写就能固定
  const st = /sticky[-_](\d+)/i.exec(u);
  if (st) return Number(st[1]) || null;

  // 服务商自己管的有效期（ipipbright 的 life-5）
  const life = /life[-_](\d+)/i.exec(u);
  if (life) return Number(life[1]) || null;

  // sessTime-N 必须配合 session 才有意义：
  // 实测只写 sessTime-30 而没有 session-<id>，每个请求照样换 IP
  const stm = /sessTime[-_](\d+)/i.exec(u);
  if (stm && /(?:^|[-_])sess(?:ion|id)[-_]/i.test(u)) return Number(stm[1]) || null;

  return null;
}

/** 用户名里有没有会话标记（有 session 的服务商通常会把同一会话固定到同一个出口） */
function sessionPinned(raw) {
  let p;
  try { p = parseProxy(raw); } catch { return false; }
  if (!p) return false;
  return /(?:^|[-_])sess(?:ion|id)/i.test(String(p.username || ''));
}

module.exports = { parseProxy, startForwarder, checkProxy, httpViaProxy, splitHostPort, stickyMinutes, sessionPinned, looksHosting };
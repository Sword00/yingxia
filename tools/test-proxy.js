'use strict';
/**
 * 代理转发自测（不依赖外网）
 * 用一个本地假目标站 + 假 SOCKS5/HTTP 代理，验证三条路径：
 *   1. 直连模式
 *   2. SOCKS5 + 账号密码（远端 DNS）
 *   3. HTTP CONNECT + Basic 认证
 * 再验证 CONNECT 隧道（浏览器走的就是这条）
 *
 * 运行：node tools/test-proxy.js
 */
const net = require('net');
const http = require('http');
const assert = require('assert');
const { startForwarder, httpViaProxy } = require('../lib/proxy');

const log = (ok, msg) => console.log(` ${ok ? '✓' : '✗'} ${msg}`);
let failed = 0;
function check(fn, msg) {
  try { fn(); log(true, msg); } catch (e) { failed++; log(false, msg + ' → ' + e.message); }
}

const BODY = 'hello-from-target';

/* ---------- 假目标站 ---------- */
function startTarget() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(BODY);
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => srv.close() }));
  });
}

/* ---------- 假 SOCKS5（要求账号密码） ---------- */
function startSocks5(user, pass) {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      let stage = 0;
      let buf = Buffer.alloc(0);
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d]);
        if (stage === 0) {
          if (buf.length < 2) return;
          const n = buf[1];
          if (buf.length < 2 + n) return;
          buf = buf.subarray(2 + n);
          sock.write(Buffer.from([0x05, 0x02])); // 要求用户名密码
          stage = 1;
        }
        if (stage === 1) {
          if (buf.length < 2) return;
          const ulen = buf[1];
          if (buf.length < 2 + ulen + 1) return;
          const u = buf.subarray(2, 2 + ulen).toString();
          const plen = buf[2 + ulen];
          if (buf.length < 3 + ulen + plen) return;
          const p = buf.subarray(3 + ulen, 3 + ulen + plen).toString();
          buf = buf.subarray(3 + ulen + plen);
          if (u !== user || p !== pass) { sock.end(Buffer.from([0x01, 0x01])); return; }
          sock.write(Buffer.from([0x01, 0x00]));
          stage = 2;
        }
        if (stage === 2) {
          if (buf.length < 5) return;
          const atyp = buf[3];
          let host;
          let off;
          if (atyp === 0x03) {
            const len = buf[4];
            if (buf.length < 5 + len + 2) return;
            host = buf.subarray(5, 5 + len).toString();
            off = 5 + len;
          } else {
            host = Array.from(buf.subarray(4, 8)).join('.');
            off = 8;
          }
          const port = buf.readUInt16BE(off);
          buf = buf.subarray(off + 2);
          const up = net.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
            sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
            if (buf.length) up.write(buf);
            sock.pipe(up); up.pipe(sock);
          });
          up.on('error', () => sock.destroy());
          stage = 3;
        }
      });
      sock.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => srv.close() }));
  });
}

/* ---------- 假 HTTP CONNECT 代理（Basic 认证） ---------- */
function startHttpProxy(user, pass) {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      let buf = '';
      const onData = (d) => {
        buf += d.toString('latin1');
        if (!buf.includes('\r\n\r\n')) return;
        sock.removeListener('data', onData);
        const lines = buf.split('\r\n');
        const m = /^CONNECT (\S+):(\d+) /.exec(lines[0]);
        const auth = lines.find((l) => /^proxy-authorization:/i.test(l)) || '';
        const expect = 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
        if (!auth.toLowerCase().includes(expect.toLowerCase())) {
          sock.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
          return;
        }
        if (!m) { sock.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
        const up = net.connect(Number(m[2]), m[1], () => {
          sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          sock.pipe(up); up.pipe(sock);
        });
        up.on('error', () => sock.destroy());
      };
      sock.on('data', onData);
      sock.on('error', () => {});
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => srv.close() }));
  });
}

/* ---------- 走 CONNECT 隧道（浏览器真实路径） ---------- */
function connectThrough(proxyPort, host, port) {
  return new Promise((resolve, reject) => {
    const s = net.connect(proxyPort, '127.0.0.1', () => {
      s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
      let buf = '';
      const onData = (d) => {
        buf += d.toString('latin1');
        if (!buf.includes('\r\n\r\n')) return;
        s.removeListener('data', onData);
        if (!/^HTTP\/1\.1 200/.test(buf)) return reject(new Error('隧道建立失败: ' + buf.split('\r\n')[0]));
        s.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        let body = '';
        s.on('data', (x) => { body += x.toString('latin1'); });
        s.on('end', () => resolve(body));
        s.on('close', () => resolve(body));
      };
      s.on('data', onData);
    });
    s.on('error', reject);
    setTimeout(() => reject(new Error('隧道超时')), 8000);
  });
}

(async () => {
  const target = await startTarget();
  const socks = await startSocks5('u1', 'p1');
  const hproxy = await startHttpProxy('u2', 'p2');

  console.log('\n代理转发自测');
  console.log('─'.repeat(60));

  // 1. 直连
  {
    const fwd = await startForwarder('');
    const r = await httpViaProxy(fwd.port, `http://127.0.0.1:${target.port}/`);
    check(() => assert.strictEqual(r.body, BODY), '直连模式');
    fwd.close();
  }

  // 2. SOCKS5 + 账密
  {
    const fwd = await startForwarder(`socks5://u1:p1@127.0.0.1:${socks.port}`);
    const r = await httpViaProxy(fwd.port, `http://127.0.0.1:${target.port}/`);
    check(() => assert.strictEqual(r.body, BODY), 'SOCKS5 + 账号密码');
    fwd.close();
  }

  // 3. SOCKS5 密码错误应失败（返回 502，而不是把请求放过去）
  {
    const fwd = await startForwarder(`socks5://u1:wrong@127.0.0.1:${socks.port}`);
    let status = 0;
    try { status = (await httpViaProxy(fwd.port, `http://127.0.0.1:${target.port}/`)).status; } catch { status = -1; }
    check(() => assert.ok(status === 502 || status === -1, '实际状态 ' + status), 'SOCKS5 错误密码被拒绝');
    fwd.close();
  }

  // 4. HTTP 代理 + Basic
  {
    const fwd = await startForwarder(`http://u2:p2@127.0.0.1:${hproxy.port}`);
    const r = await httpViaProxy(fwd.port, `http://127.0.0.1:${target.port}/`);
    check(() => assert.strictEqual(r.body, BODY), 'HTTP 代理 + Basic 认证');
    fwd.close();
  }

  // 5. CONNECT 隧道（浏览器路径）
  {
    const fwd = await startForwarder(`socks5://u1:p1@127.0.0.1:${socks.port}`);
    const body = await connectThrough(fwd.port, '127.0.0.1', target.port);
    check(() => assert.ok(body.includes(BODY), 'CONNECT 隧道返回了目标内容'), 'CONNECT 隧道（浏览器实际路径）');
    fwd.close();
  }

  // 6. 代理串格式解析
  {
    const { parseProxy } = require('../lib/proxy');
    check(() => {
      assert.deepStrictEqual(
        (({ protocol, host, port, username, password }) => ({ protocol, host, port, username, password }))(parseProxy('1.2.3.4:8080:user:pass')),
        { protocol: 'http', host: '1.2.3.4', port: 8080, username: 'user', password: 'pass' });
    }, '解析 host:port:user:pass 格式');
    check(() => {
      const p = parseProxy('socks5://a:b@h.com:1080');
      assert.strictEqual(p.protocol, 'socks5');
      assert.strictEqual(p.port, 1080);
      assert.strictEqual(p.username, 'a');
    }, '解析 socks5:// 格式');
  }

  console.log('─'.repeat(60));
  console.log(failed ? ` ${failed} 项失败\n` : ' 全部通过\n');

  target.close(); socks.close(); hproxy.close();
  process.exit(failed ? 1 : 0);
})();

'use strict';
/**
 * 入口：静态页面 + API 服务
 * 默认监听 127.0.0.1:50325（和 AdsPower 一致，方便脚本直接切过来）
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const api = require('./lib/api');
const launcher = require('./lib/launcher');
const { sessions, settings, DATA_DIR } = require('./lib/db');
const crypto = require('crypto');

// 本机服务令牌：给启动器（全局热键）用，浏览器端拿不到
let serviceToken = settings.get('service.token', '');
if (!serviceToken) {
  serviceToken = crypto.randomBytes(24).toString('hex');
  settings.set('service.token', serviceToken);
}
try {
  fs.writeFileSync(path.join(DATA_DIR, 'service.token'), serviceToken, 'utf8');
} catch { /* 写不了也不影响主流程 */ }

// 上次「软件内更新」时被占用的文件会被改名成 *.old-<时间>，下次启动顺手清掉
try {
  for (const f of fs.readdirSync(__dirname)) {
    if (f.includes('.old-')) { try { fs.unlinkSync(path.join(__dirname, f)); } catch { /* 还占用着，下次再说 */ } }
  }
} catch { /* 目录读不了就算了 */ }

const PORT = Number(process.env.PB_PORT) || 50325;
const HOST = process.env.PB_HOST || '127.0.0.1';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(JSON.parse(raw)); } catch { resolve({}); }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.join(PUBLIC_DIR, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || HOST}`);
  const pathname = decodeURIComponent(url.pathname);
  const query = Object.fromEntries(url.searchParams.entries());

  if (pathname.startsWith('/api/') || pathname === '/status') {
    // 登录校验：只放行登录、取当前用户、健康检查
    const token = req.headers['x-token'] ||
      (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    // 启动器用服务令牌调用（热键），其余走正常登录会话
    if (token && token === serviceToken) {
      req.user = { id: 'service', username: '本机服务', role: 'admin' };
    } else {
      req.user = sessions.user(token);
    }
    const open = pathname === '/api/auth/login' ||
      pathname === '/api/auth/me' ||
      pathname === '/api/status' ||   // 启动器的健康检查要用，必须放行
      pathname === '/api/fp/egress' || // 环境指纹页（浏览器里的标签页）没有登录态，只读地理信息
      pathname === '/status';
    if (!open && !req.user) {
      res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '未登录' }));
      return;
    }

    // 更新包可能几百 MB：这条路由不读 JSON，直接把请求流交给处理函数
    if (req.method === 'POST' && pathname === '/api/update/apply') {
      const handled = await api.handle(req, res, pathname, query, {});
      if (!handled) {
        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: '接口不存在: ' + pathname }));
      }
      return;
    }

    let body = {};
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      // 上传插件是 base64 打包进来的，单独放宽上限（普通接口仍然 2MB）
      const limit = pathname === '/api/extensions/upload' ? 96 * 1024 * 1024 : 2 * 1024 * 1024;
      try { body = await readBody(req, limit); } catch (e) {
        res.writeHead(413).end(JSON.stringify({ ok: false, error: e.message }));
        return;
      }
    }
    if (pathname === '/status') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ code: 0, msg: 'success', data: { ok: true, version: api.VERSION, running: launcher.listRunning() } }));
      return;
    }
    const handled = await api.handle(req, res, pathname, query, body);
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: '接口不存在: ' + pathname }));
    }
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }
  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log('');
  console.log('  影匣 v' + api.VERSION);
  console.log('  管理界面   http://' + HOST + ':' + PORT + '/');
  console.log('  Local API  http://' + HOST + ':' + PORT + '/api/v1/');
  console.log('');

  // 上一次运行（崩溃 / 被强杀）可能留下还开着的浏览器：
  // 它们的代理转发端口已经没了，界面会一直报 ERR_PROXY_CONNECTION_FAILED
  setTimeout(() => {
    const n = launcher.sweepOrphans();
    if (n) console.log('  已清理 ' + n + ' 个上次遗留的浏览器进程');
    // 老版本删环境只删记录不删目录，攒下来能占上 GB，顺手扫掉
    const swept = launcher.sweepOrphanDirs();
    if (swept.count) {
      console.log('  已清理 ' + swept.count + ' 个无主环境目录，释放 ' +
        (swept.bytes / 1048576).toFixed(0) + ' MB');
    }
  }, 800);
});

// 父进程（启动器）没了就自己退出，避免变成孤儿进程占着端口
if (process.env.PB_PARENT_PID) {
  const ppid = Number(process.env.PB_PARENT_PID);
  if (ppid > 0) {
    setInterval(() => {
      try {
        process.kill(ppid, 0);
      } catch {
        console.log('  启动器已退出，服务随之退出');
        process.exit(0);
      }
    }, 2000).unref();
  }
}

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 被占用（可能是 AdsPower 正在运行），用 PB_PORT=其他端口 启动`);
    process.exit(1);
  }
  throw e;
});

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\n正在关闭所有环境…');
  await launcher.stopAll();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

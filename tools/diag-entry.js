'use strict';
/**
 * 入口失败诊断：带代理拉起内核，用 CDP 抓网络与控制台，找出失败请求和响应体
 *
 * 用法：node tools/diag-entry.js "<liveUrl>" [秒数]
 *   - 代理自动从 dist 数据库里取「代理-2」(ISP zone)
 *   - 窗口放在屏幕外，不打扰
 *   - 不用 Runtime.enable（该内核有反 CDP 补丁），只订阅 Network / Log 事件
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const { CDP } = require('../lib/cdp');
const { startForwarder } = require('../lib/proxy');

const ROOT = path.join(__dirname, '..');
const EXE = process.env.PB_EXE || ['kernel/chrome-win/chrome.exe', 'kernel/chrome.exe']
  .map((p) => path.join(ROOT, p))
  .find((p) => fs.existsSync(p));
const DB = path.join(ROOT, 'dist', 'FingerprintBrowser', 'data', 'app.db');

function proxyUrlFromDb() {
  const db = new DatabaseSync(DB, { readOnly: true });
  const rows = db.prepare("SELECT name, url FROM proxy").all();
  db.close();
  const isp = rows.find((r) => /isp/i.test(r.url)) || rows[0];
  return isp ? isp.url : '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const target = process.argv[2];
  const seconds = Number(process.argv[3]) || 20;
  if (!target) { console.error('用法: node tools/diag-entry.js "<liveUrl>" [秒数]'); process.exit(1); }
  if (!EXE) { console.error('找不到内核'); process.exit(1); }

  const proxyUrl = process.env.PB_PROXY || proxyUrlFromDb();
  if (!proxyUrl) { console.error('没有可用代理'); process.exit(1); }

  const fwd = await startForwarder(proxyUrl);
  console.log('代理转发端口:', fwd.port);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbdiag-'));
  const port = 9400 + Math.floor(Math.random() * 300);
  const args = [
    `--user-data-dir=${dir}`,
    `--remote-debugging-port=${port}`,
    `--proxy-server=127.0.0.1:${fwd.port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--window-position=-32000,-32000',
    '--window-size=900,700',
    '--fingerprint=778899',
    '--fingerprint-platform=windows',
    '--fingerprint-brand=Chrome',
    '--timezone=America/New_York',
    '--lang=en-US',
    '--accept-lang=en-US,en',
    target,
  ];
  const child = spawn(EXE, args, { stdio: 'ignore' });

  let ws = '';
  for (let i = 0; i < 60; i++) {
    await sleep(250);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) });
      const j = await r.json();
      if (j.webSocketDebuggerUrl) { ws = j.webSocketDebuggerUrl; break; }
    } catch { /* 还没起来 */ }
  }
  if (!ws) { console.error('调试端口没起来'); child.kill(); fwd.close(); process.exit(1); }

  const cdp = new CDP(ws);
  await cdp.connect(8000);
  const { targetInfos = [] } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });

  const responses = new Map();   // requestId -> {url, status, type}
  const requests = new Map();    // requestId -> {url, method}
  const failures = [];
  const consoleErrs = [];

  await cdp.send('Network.enable', {}, sessionId).catch((e) => console.log('Network.enable 失败:', e.message));
  await cdp.send('Log.enable', {}, sessionId).catch(() => {});
  await cdp.send('Page.enable', {}, sessionId).catch(() => {});

  cdp.on('Network.requestWillBeSent', (p) => {
    if (p && p.request) requests.set(p.requestId, { url: p.request.url, method: p.request.method });
  });
  cdp.on('Network.responseReceived', (p) => {
    if (!p || !p.response) return;
    responses.set(p.requestId, { url: p.response.url, status: p.response.status, type: p.type });
  });
  cdp.on('Network.loadingFailed', (p) => {
    const r = requests.get(p.requestId) || responses.get(p.requestId);
    failures.push({
      url: r ? r.url : '(未知)',
      error: p.errorText,
      blockedReason: p.blockedReason || '',
      canceled: p.canceled,
    });
  });
  cdp.on('Log.entryAdded', (p) => {
    const e = p && p.entry;
    if (e && (e.level === 'error' || e.level === 'warning')) consoleErrs.push({ level: e.level, text: e.text, url: e.url || '' });
  });

  // 重新导航一次，确保事件都被捕获到
  await cdp.send('Page.navigate', { url: target }, sessionId).catch(() => {});
  await sleep(seconds * 1000);

  console.log(`\n===== 失败请求（status >= 400）=====`);
  const bad = [...responses.entries()].filter(([, v]) => v.status >= 400);
  if (!bad.length) console.log('（无）');
  for (const [id, v] of bad) {
    console.log(`\n[${v.status}] ${v.type} ${v.url}`);
    try {
      const b = await cdp.send('Network.getResponseBody', { requestId: id }, sessionId);
      const body = b.base64Encoded ? Buffer.from(b.body, 'base64').toString('utf8') : b.body;
      console.log('  响应体:', String(body).slice(0, 500).replace(/\s+/g, ' '));
    } catch (e) { console.log('  （拿不到响应体:', e.message, '）'); }
  }

  console.log(`\n===== 网络失败（无响应）=====`);
  const realFail = failures.filter((f) => !f.canceled);
  if (!realFail.length) console.log('（无，被取消的不算）');
  for (const f of realFail.slice(0, 15)) console.log(`  ${f.error}${f.blockedReason ? " [blocked:" + f.blockedReason + "]" : ""}  ${f.url}`);

  console.log(`\n===== 控制台错误/警告 =====`);
  if (!consoleErrs.length) console.log('（无）');
  for (const c of consoleErrs.slice(0, 15)) console.log(`  [${c.level}] ${c.text.slice(0, 200)}`);

  cdp.close();
  try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  fwd.close();
  await sleep(500);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  process.exit(0);
})().catch((e) => { console.error('诊断失败:', e.message); process.exit(2); });

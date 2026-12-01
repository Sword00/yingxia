'use strict';
/**
 * canvas 方案验收（148 内核 + 内核级 canvas 伪装 + measureText 兜底）
 *
 * 验收项：
 *   1. 内核 canvas 伪装开启时读像素不崩（getImageData / toDataURL / toBlob 全过）
 *   2. 不同 seed 的 canvas 哈希不同（内核噪声真的按 seed 区分）
 *   3. 同一 seed 连跑两次哈希一致（指纹要稳定）
 *   4. measureText 经 JS 兜底后不为 0
 *
 * 用法：node tools/verify-canvas-layer.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const fp = require('../lib/fp');

const ROOT = path.join(__dirname, '..');
const EXE = process.env.PB_KERNEL || ['kernel/chrome-win/chrome.exe', 'kernel/chrome.exe']
  .map((p) => path.join(ROOT, p))
  .find((p) => fs.existsSync(p));

const SHIM = fp.measureTextScript();

const PAGE = `<!doctype html><meta charset="utf-8"><title>canvas layer</title><body>
<script>${SHIM}</script>
<script>
(function(){
  var send = function(o){ try { fetch('/report', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(o) }); } catch(e){} };
  setTimeout(function(){
    var out = { stage: 'done' };
    try {
      var c = document.createElement('canvas'); c.width = 220; c.height = 40;
      var x = c.getContext('2d');
      x.fillStyle = '#f60'; x.fillRect(0, 0, 120, 30);
      x.fillStyle = '#069'; x.font = '16px Arial';
      x.fillText('指纹测试 abc', 4, 26);

      // 4. measureText 兜底
      var m = x.measureText('指纹测试 abc');
      out.measureWidth = Math.round(m.width * 100) / 100;
      out.measureLatin = Math.round(x.measureText('hello world').width * 100) / 100;
      // 诊断：补丁是否装上、DOM 能不能量出宽度
      try { out.shimText = String(CanvasRenderingContext2D.prototype.measureText).slice(0, 40); } catch (e) { out.shimText = 'err'; }
      try {
        var span = document.createElement('span');
        span.textContent = '指纹测试 abc';
        span.style.cssText = 'position:absolute;left:-99999px;top:0;white-space:pre;visibility:hidden;font:16px Arial';
        document.body.appendChild(span);
        out.domWidth = Math.round(span.getBoundingClientRect().width * 100) / 100;
        document.body.removeChild(span);
      } catch (e) { out.domWidth = 'err'; }
      try {
        var mt = document.createElement('canvas').getContext('2d').measureText('x');
        out.canRedefine = false;
        Object.defineProperty(mt, 'width', { value: 123, configurable: true });
        out.canRedefine = mt.width === 123;
      } catch (e) { out.canRedefine = 'err:' + e.message; }
      out.ownOnCtx = Object.prototype.hasOwnProperty.call(x, 'measureText');
      out.onProto = Object.prototype.hasOwnProperty.call(CanvasRenderingContext2D.prototype, 'measureText');
      out.sameFn = x.measureText === CanvasRenderingContext2D.prototype.measureText;
      try {
        var m4 = x.measureText('指纹测试 abc');
        out.m4width = m4.width;
        var desc = Object.getOwnPropertyDescriptor(m4, 'width');
        out.m4own = desc ? JSON.stringify({ v: desc.value, get: !!desc.get, cfg: desc.configurable }) : 'none';
        out.m4isTM = (typeof TextMetrics !== 'undefined') && (Object.getPrototypeOf(m4) === TextMetrics.prototype);
      } catch (e) { out.m4own = 'err:' + e.message; }

      // 1. 读像素不崩
      var d = x.getImageData(0, 0, 220, 40);
      out.imageBytes = d.data.length;
      var d2 = x.getImageData(0, 0, 220, 40);
      out.stableReadback = d.data.length === d2.data.length &&
        d.data[0] === d2.data[0] && d.data[400] === d2.data[400];

      // 2. canvas 哈希
      var u = c.toDataURL();
      var h = 0; for (var i = 0; i < u.length; i++) h = (h * 31 + u.charCodeAt(i)) >>> 0;
      out.dataUrlHash = h;
      out.dataUrlLen = u.length;

      // 3. toBlob 也过一遍
      c.toBlob(function(){ send(out); });
    } catch (e) {
      out.stage = 'error'; out.error = String(e && e.message || e);
      send(out);
    }
  }, 300);
})();
</script></body>`;

function startServer() {
  return new Promise((resolve) => {
    let done;
    const finished = new Promise((r) => { done = r; });
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/report') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(204); res.end();
          try { done(JSON.parse(body)); } catch { done({ stage: 'error', error: 'bad json' }); }
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, finished, close: () => server.close() }));
  });
}

async function run(seed) {
  const srv = await startServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbcl-'));
  const args = [
    `--user-data-dir=${dir}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    `--fingerprint=${seed}`,
    '--fingerprint-platform=windows',
    '--fingerprint-brand=Chrome',
    `http://127.0.0.1:${srv.port}/probe`,
  ];
  const child = spawn(EXE, args, { stdio: 'ignore' });
  const timeout = new Promise((r) => setTimeout(() => r({ stage: 'timeout' }), 25000));
  const out = await Promise.race([srv.finished, timeout]);
  try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  srv.close();
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  return out;
}

(async () => {
  if (!EXE) { console.error('找不到内核'); process.exit(1); }
  console.log('内核:', EXE);
  console.log('版本:', require('child_process').execFileSync('powershell',
    ['-NoProfile', '-Command', `(Get-Item '${EXE}').VersionInfo.FileVersion`], { encoding: 'utf8' }).trim());

  const a = await run(111);
  const b = await run(111);
  const c = await run(222);

  const checks = [
    ['读像素不崩（getImageData 有返回）', a.stage === 'done' && a.imageBytes > 0, `bytes=${a.imageBytes}`],
    ['同一页两次读回一致', a.stableReadback === true, String(a.stableReadback)],
    ['measureText 不为 0', a.measureWidth > 0, `cjk=${a.measureWidth} latin=${a.measureLatin}`],
    ['诊断 补丁已安装', /native code/.test(String(a.shimText)), String(a.shimText)],
    ['诊断 DOM 能量出宽度', Number(a.domWidth) > 0, String(a.domWidth)],
    ['诊断 可覆写 width', a.canRedefine === true, String(a.canRedefine)],
    ['诊断 返回对象 width 描述符', a.m4width > 0, `w=${a.m4width} desc=${a.m4own} isTextMetrics=${a.m4isTM}`],
    ['同 seed 两次哈希一致', a.dataUrlHash === b.dataUrlHash, `${a.dataUrlHash} vs ${b.dataUrlHash}`],
    ['不同 seed 哈希不同', a.dataUrlHash !== c.dataUrlHash, `${a.dataUrlHash} vs ${c.dataUrlHash}`],
  ];

  console.log('');
  let bad = 0;
  for (const [name, ok, detail] of checks) {
    if (!ok) bad++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name.padEnd(26)} ${detail}`);
  }
  console.log(`\n${checks.length - bad}/${checks.length} 项通过`);
  if (a.stage === 'error') console.log('页面报错:', a.error);
  process.exit(bad ? 1 : 0);
})().catch((e) => { console.error('验收失败:', e.message); process.exit(2); });

'use strict';
/**
 * canvas 补丁死锁定位
 *
 * 内核开启 canvas 伪装后，页面读像素会挂住。这个脚本把 canvas 操作拆成
 * 一步步，每步完成后往本地服务器上报，最后收到的步骤就是卡住的位置。
 *
 * 用法：node tools/probe-canvas.js [--headed]
 *   --headed  用真实窗口（放在屏幕外）而不是无头，用来区分是不是无头特有
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const EXE = process.env.PB_KERNEL || ['kernel/chrome-win/chrome.exe', 'kernel/chrome.exe']
  .map((p) => path.join(ROOT, p))
  .find((p) => fs.existsSync(p));

const PAGE = `<!doctype html><meta charset="utf-8"><title>canvas probe</title><body>
<script>
(function(){
  var steps = [];
  var send = function(name, extra){
    var o = { step: name };
    if (extra) for (var k in extra) o[k] = extra[k];
    steps.push(name);
    try { fetch('/report', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(o) }); } catch(e){}
  };

  // 每步之间留出时间让 beacon 发出去
  var run = function(i){
    if (i >= list.length) { send('done', { all: steps }); return; }
    var s = list[i];
    try {
      var extra = s.fn();
      send(s.name, extra);
    } catch (e) {
      send(s.name + ':THREW', { error: String(e && e.message || e) });
      return;
    }
    setTimeout(function(){ run(i + 1); }, 250);
  };

  var c, x;
  var list = [
    { name: '1.create-canvas', fn: function(){ c = document.createElement('canvas'); c.width = 220; c.height = 40; return { ok: true }; } },
    { name: '2.get-context-2d', fn: function(){ x = c.getContext('2d'); return { ok: !!x }; } },
    { name: '3.fill-rect', fn: function(){ x.fillStyle = '#fff'; x.fillRect(0, 0, 220, 40); return { ok: true }; } },
    { name: '4.fill-text', fn: function(){ x.fillStyle = '#000'; x.font = '16px Arial'; x.fillText('指纹测试 abc', 4, 26); return { ok: true }; } },
    { name: '5.measure-text', fn: function(){
        var r = {};
        var m = function(font, txt){
          try { x.font = font; return Math.round(x.measureText(txt).width * 100) / 100; } catch(e){ return 'err'; }
        };
        r.arial_cjk   = m('16px Arial', '指纹测试 abc');
        r.arial_latin = m('16px Arial', 'hello world');
        r.sans_latin  = m('16px sans-serif', 'hello world');
        r.default     = m('', 'hello world');
        return r;
      } },
    { name: '6.to-data-url', fn: function(){ var u = c.toDataURL(); var h = 0; for (var i = 0; i < u.length; i++) h = (h * 31 + u.charCodeAt(i)) >>> 0; return { len: u.length, hash: h }; } },
    { name: '7.get-image-data', fn: function(){ var d = x.getImageData(0, 0, 220, 40); return { px: d.data.length }; } },
    { name: '8.to-blob', fn: function(){ c.toBlob(function(){}); return { ok: true }; } },
  ];

  send('0.script-start');
  setTimeout(function(){ run(0); }, 200);
})();
</script></body>`;

function startServer() {
  return new Promise((resolve) => {
    const events = [];
    let done;
    const finished = new Promise((r) => { done = r; });
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/report') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(204); res.end();
          try {
            const o = JSON.parse(body);
            events.push(o);
            const extra = Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'step'));
            console.log(`  [step] ${o.step}  ${JSON.stringify(extra)}`);
            if (o.step === 'done' || /:THREW$/.test(o.step)) done(o);
          } catch { /* ignore */ }
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, finished, close: () => server.close() }));
  });
}

async function runOnce(label, headed) {
  const srv = await startServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbcanvas-'));
  const args = [
    `--user-data-dir=${dir}`,
    '--no-first-run',
    '--no-default-browser-check',
    `--fingerprint=${process.env.PB_SEED || '123456'}`,
    '--fingerprint-platform=windows',
    '--fingerprint-brand=Chrome',
    // 只关 canvas 以外的都不关；这里特意不传 disable-spoofing=canvas，让 canvas 补丁生效
    `http://127.0.0.1:${srv.port}/probe`,
  ];
  if (headed) args.unshift('--window-position=-32000,-32000', '--window-size=400,300');
  else args.unshift('--headless=new', '--disable-gpu');
  // PB_NOSPOOF=1：模拟产品默认配置（launcher 默认就带 --disable-spoofing=canvas）
  if (process.env.PB_NOSPOOF) args.push('--disable-spoofing=canvas');

  const child = spawn(EXE, args, { stdio: 'ignore' });
  const timeout = new Promise((r) => setTimeout(() => r({ step: 'TIMEOUT' }), 20000));
  const result = await Promise.race([srv.finished, timeout]);
  try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  srv.close();
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  console.log(`\n>>> ${label} 最后一步: ${result.step}`);
  return result;
}

(async () => {
  if (!EXE) { console.error('找不到内核'); process.exit(1); }
  const headed = process.argv.includes('--headed');
  const r = await runOnce(headed ? '真实窗口（屏幕外）' : '无头模式', headed);
  if (r.step === 'TIMEOUT') {
    console.log('结果：超时——说明卡在上面最后打印的那一步（该步没有回报）。');
  }
})().catch((e) => { console.error('探测失败:', e.message); process.exit(2); });

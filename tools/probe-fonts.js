'use strict';
/**
 * 探测内核在「macOS 画像 + Windows 宿主」下的字体行为
 *
 * 不能用 CDP：这个内核有反 CDP 补丁（Runtime.enable 会挂住）。
 * 改成本地起一个页面，让页面自己跑探测再把结果 POST 回来。
 *
 * 用法：node tools/probe-fonts.js            只测伪装开启
 *       node tools/probe-fonts.js --no-spoof  再加一次 --disable-spoofing=font 对照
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

const PAGE = `<!doctype html><meta charset="utf-8"><title>probe</title><body>
<script>
(function(){
  var send = function(o){ try { fetch('/report', { method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify(o) }); } catch(e){} };
  send({ stage: 'script-start' });
  var r = { stage: 'done' };
  try {
    r.platform = navigator.platform;
    r.ua = navigator.userAgent;

    // document.fonts.check() 在这个内核里不可靠（不存在的字体也返回 true），
    // 改用字宽：只有真正可用的字体才会和「缺失基线」量出不同宽度。
    var measure = function(font){
      var c = document.createElement('canvas'); c.width = 400; c.height = 60;
      var x = c.getContext('2d'); x.font = '32px ' + font;
      return Math.round(x.measureText('中文测试ABC').width * 100) / 100;
    };
    r.baseline_missing = measure('"NoSuchFontXYZ"');
    r.w_PingFang   = measure('"PingFang SC"');
    r.w_Menlo      = measure('"Menlo"');
    r.w_HelveticaN = measure('"Helvetica Neue"');
    r.w_SimSun     = measure('"SimSun"');
    r.w_YaHei      = measure('"Microsoft YaHei"');
    r.w_Arial      = measure('"Arial"');

    // 判定：和基线不同 = 该字体真实可用（或被内核替换成了别的字形）
    var vis = function(v){ return Math.abs(v - r.baseline_missing) > 0.01; };
    r.visible = {
      PingFang: vis(r.w_PingFang), Menlo: vis(r.w_Menlo), HelveticaNeue: vis(r.w_HelveticaN),
      SimSun: vis(r.w_SimSun), YaHei: vis(r.w_YaHei), Arial: vis(r.w_Arial),
    };

    // 墨迹密度：豆腐块是空心方框（密度约 0.18），真汉字笔画多（明显更高）
    var ink = function(font){
      var c = document.createElement('canvas'); c.width = 300; c.height = 80;
      var x = c.getContext('2d');
      x.fillStyle = '#fff'; x.fillRect(0, 0, 300, 80);
      x.fillStyle = '#000'; x.font = '48px ' + font;
      x.fillText('测试', 4, 60);
      var d = x.getImageData(0, 0, 300, 80).data;
      var minX = 1e9, minY = 1e9, maxX = -1, maxY = -1, dark = 0;
      for (var y = 0; y < 80; y++) for (var px = 0; px < 300; px++) {
        var i = (y * 300 + px) * 4;
        if (d[i] < 128) { dark++; if (px < minX) minX = px; if (px > maxX) maxX = px; if (y < minY) minY = y; if (y > maxY) maxY = y; }
      }
      if (maxX < 0) return { dark: 0, ratio: 0 };
      var area = (maxX - minX + 1) * (maxY - minY + 1);
      return { dark: dark, ratio: Math.round(dark / area * 1000) / 1000, box: (maxX - minX + 1) + 'x' + (maxY - minY + 1) };
    };
    r.ink_PingFang = ink('"PingFang SC"');
    r.ink_SimSun   = ink('"SimSun"');
    r.ink_Missing  = ink('"NoSuchFontXYZ"');
  } catch (e) {
    r.stage = 'error';
    r.error = String(e && e.message || e);
  }
  send(r);
})();
</script></body>`;

function startServer() {
  return new Promise((resolve) => {
    let done;
    const finished = new Promise((r) => { done = r; });
    const server = http.createServer((req, res) => {
      console.log(`  [http] ${req.method} ${req.url}`);
      if (req.method === 'POST' && req.url === '/report') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(204); res.end();
          let parsed;
          try { parsed = JSON.parse(body); } catch { parsed = { error: 'bad json' }; }
          // 先到的可能是 script-start 探针，等最终结果
          if (parsed && parsed.stage === 'script-start') return;
          done(parsed);
        });
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PAGE);
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ port: server.address().port, finished, close: () => server.close() });
    });
  });
}

async function runOnce(label, spoofFonts) {
  const srv = await startServer();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pbfont-'));
  // 这个内核的 canvas 补丁在部分机器上会死锁（getImageData 永久挂住），
  // 所以两次都关掉 canvas，只对比字体。
  const args = [
    `--user-data-dir=${dir}`,
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--fingerprint=123456',
    '--fingerprint-platform=macos',
    '--fingerprint-brand=Chrome',
    spoofFonts ? '--disable-spoofing=canvas' : '--disable-spoofing=canvas,font',
    `http://127.0.0.1:${srv.port}/probe`,
  ];
  const child = spawn(EXE, args, { stdio: 'ignore' });
  const timeout = new Promise((r) => setTimeout(() => r({ error: '超时：页面没有回报（可能被内核拦住了）' }), 25000));
  const result = await Promise.race([srv.finished, timeout]);
  try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  srv.close();
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  console.log(`\n===== ${label} =====`);
  console.log(JSON.stringify(result, null, 2));
  return result;
}

(async () => {
  if (!EXE) { console.error('找不到内核'); process.exit(1); }
  const a = await runOnce('字体伪装开启（macOS 画像 / Windows 宿主）', true);
  if (process.argv.includes('--no-spoof')) {
    const b = await runOnce('对照：关掉字体伪装', false);
    console.log('\n===== 两次的差异 =====');
    let any = false;
    for (const k of Object.keys(a)) {
      if (String(a[k]) !== String(b[k])) { console.log(`  ${k}: 开启=${a[k]}  关闭=${b[k]}`); any = true; }
    }
    if (!any) console.log('  完全一致（说明这个内核在这台机器上没改字体行为）');
  }
})().catch((e) => { console.error('探测失败:', e.message); process.exit(2); });

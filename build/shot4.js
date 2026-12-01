const fs = require('fs'), path = require('path'), os = require('os');
const { spawn } = require('child_process');
const { CDP } = require('../lib/cdp');
const dir = path.join(os.tmpdir(), 'pb-bm-' + Date.now());
const child = spawn('C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  [`--user-data-dir=${dir}`, '--remote-debugging-port=0', '--headless=new', '--window-size=1440,900',
   '--no-first-run', '--no-default-browser-check', '--disable-gpu', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const f = path.join(dir, 'DevToolsActivePort');
  let port = 0;
  for (let i = 0; i < 100; i++) { if (fs.existsSync(f)) { port = +fs.readFileSync(f, 'utf8').split('\n')[0]; if (port) break; } await sleep(150); }
  const cdp = new CDP(`ws://127.0.0.1:${port}${fs.readFileSync(f, 'utf8').split('\n')[1]}`);
  await cdp.connect(8000);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: targetInfos.find(t => t.type === 'page').targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId);
  await cdp.send('Page.navigate', { url: 'http://127.0.0.1:50325/' }, sessionId);
  await sleep(2000);
  await cdp.send('Runtime.evaluate', { expression: `document.querySelector('[data-action=batch-new]').click()` }, sessionId);
  await sleep(800);
  // 填首页并通过界面创建
  await cdp.send('Runtime.evaluate', { expression: `(() => {
    const set = (id, v) => { const el = document.getElementById(id); const s = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; s.call(el, v); el.dispatchEvent(new Event('input',{bubbles:true})); };
    set('b-count','2'); set('b-prefix','界面测试-'); set('b-home','https://zyxinxi.com/login');
  })()`, awaitPromise: false }, sessionId);
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
  fs.writeFileSync('build/batch-modal.png', Buffer.from(shot.data, 'base64'));
  await cdp.send('Runtime.evaluate', { expression: `[...document.querySelectorAll('.modal button')].find(b=>b.innerText.includes('创建')).click()` }, sessionId);
  await sleep(2500);
  console.log('toast:', (await cdp.send('Runtime.evaluate', { expression: `document.querySelector('#toast').innerText`, returnByValue: true }, sessionId)).result.value);
  const list = await (await fetch('http://127.0.0.1:50325/api/envs')).json();
  console.log('界面建的环境:', list.data.filter(e => e.name.startsWith('界面测试-')).map(e => e.name + ' -> ' + e.homepage).join(' | '));
  cdp.close(); spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  setTimeout(() => process.exit(0), 500);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });

'use strict';
/* 真实浏览器联测：主控在输入框里打字 → 目标窗口的同一个输入框应该拿到同样的文字
 * 用法：node tools/sync-input-test.js <appPort> <token> <masterEnvId> <targetEnvId>
 */
const PATH = require('path');
const APP = process.argv[2];
const TOKEN = process.argv[3];
const MASTER = process.argv[4];
const TARGET = process.argv[5];
const BASE = `http://127.0.0.1:${APP}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const PAGE = 'data:text/html,' + encodeURIComponent(`<!doctype html><meta charset=utf-8>
<body style="font:16px sans-serif;padding:40px">
<h1>输入同步测试</h1>
<form>
  <label>用户名 <input id="user" name="user" placeholder="用户名" style="width:260px;padding:6px"></label>
  <br><br>
  <label>密码 <input id="pass" name="pass" type="password" placeholder="密码" style="width:260px;padding:6px"></label>
  <br><br>
  <button id="go" type="button">提交</button>
</form>
<script>window.__clicks=0;document.getElementById('go').onclick=function(){window.__clicks++;};</script>`);

async function api(p, { method = 'GET', body } = {}) {
  const r = await fetch(BASE + p, {
    method, headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json();
  if (j.ok === false) throw new Error(p + ' → ' + j.error);
  return j.data;
}

async function pageWs(envId) {
  const envs = await api('/api/envs');
  const e = envs.find((x) => x.id === envId);
  if (!e || !e.debug_port) throw new Error('环境没在运行：' + envId);
  const list = await (await fetch(`http://127.0.0.1:${e.debug_port}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && /^data:/.test(t.url)) || list.find((t) => t.type === 'page');
  return page.webSocketDebuggerUrl;
}

const { CDP } = require(PATH.join(__dirname, '..', 'lib', 'cdp.js'));

async function evalIn(cdp, sid, expr) {
  const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sid);
  return r.result && r.result.value;
}

async function main() {
  const mws = await pageWs(MASTER);
  const tws = await pageWs(TARGET);
  const mc = new CDP(mws); await mc.connect(8000);
  const tc = new CDP(tws); await tc.connect(8000);
  await mc.send('Page.navigate', { url: PAGE });
  await tc.send('Page.navigate', { url: PAGE });
  await wait(1800);

  await api('/api/sync/start', { method: 'POST', body: { master: MASTER, targets: [TARGET] } });
  console.log('✓ 同步已开启');
  await wait(1000);

  const mSid = (await mc.send('Runtime.evaluate', { expression: '1' })) && undefined;
  void mSid;

  // 1) 主控点进「用户名」输入框
  const rect = JSON.parse(await evalIn(mc, undefined, `(function(){var r=document.getElementById('user').getBoundingClientRect();return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2});})()`));
  await mc.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await mc.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rect.x, y: rect.y, button: 'left', clickCount: 1 });
  await wait(300);
  // 2) 在全站真实输入（用 CDP 的 insertText，相当于人在打字）
  await mc.send('Input.insertText', { text: 'hello_sync_123' });
  await wait(200);
  // 3) 点「提交」让这一段输入 flush 出去
  const goRect = JSON.parse(await evalIn(mc, undefined, `(function(){var r=document.getElementById('go').getBoundingClientRect();return JSON.stringify({x:r.left+r.width/2,y:r.top+r.height/2});})()`));
  await mc.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: goRect.x, y: goRect.y, button: 'left', clickCount: 1 });
  await mc.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: goRect.x, y: goRect.y, button: 'left', clickCount: 1 });
  await wait(1500);

  const mUser = await evalIn(mc, undefined, `document.getElementById('user').value`);
  const tUser = await evalIn(tc, undefined, `document.getElementById('user').value`);
  const mClicks = await evalIn(mc, undefined, `window.__clicks`);
  const tClicks = await evalIn(tc, undefined, `window.__clicks`);
  console.log('主控 user =', JSON.stringify(mUser), '| 目标 user =', JSON.stringify(tUser));
  console.log('主控 点击次数 =', mClicks, '| 目标 点击次数 =', tClicks);

  const okInput = mUser === 'hello_sync_123' && tUser === mUser;
  const okClick = mClicks === tClicks;
  console.log('\n输入同步：', okInput ? '✓ 目标输入框拿到了同样的文字' : '✗ 不一致');
  console.log('点击同步：', okClick ? '✓ 按钮点击次数一致' : '✗ 不一致');

  await api('/api/sync/stop', { method: 'POST' });
  mc.close(); tc.close();
  process.exit(okInput && okClick ? 0 : 1);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });

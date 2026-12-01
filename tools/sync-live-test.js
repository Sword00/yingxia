'use strict';
/* 真实浏览器联测：主控打开一个带 target=_blank 的页面 → 点链接 → 目标应开到同一地址且没有空白页
 * 用法：node tools/sync-live-test.js <appPort> <token> <masterEnvId> <targetEnvId>
 */
const APP = process.argv[2] || '50325';
const TOKEN = process.argv[3] || '';
const SRC = makeSrc();
const BASE = `http://127.0.0.1:${APP}`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSrc() {
  return 'data:text/html,' + encodeURIComponent(`<!doctype html><meta charset=utf-8><title>sync test</title>
<body style="font:16px sans-serif;padding:40px">
<h1>同步测试页</h1>
<a id=lnk href="https://example.com/?from=sync-test" target="_blank">点我（新标签打开）</a>
<script>
document.getElementById('lnk').addEventListener('click', function(e){});
</script>`);
}

async function api(p, { method = 'GET', body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (TOKEN) headers['X-Token'] = TOKEN;
  const r = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json();
  if (j.ok === false) throw new Error(p + ' → ' + j.error);
  return j.data;
}

async function pages(envId) {
  const envs = await api('/api/envs');
  const e = envs.find((x) => x.id === envId);
  if (!e || !e.debug_port) throw new Error('环境没在运行：' + envId);
  const list = await (await fetch(`http://127.0.0.1:${e.debug_port}/json/list`)).json();
  return { port: e.debug_port, list: list.filter((t) => t.type === 'page') };
}

async function main() {
  const m = await pages(process.argv[4]);
  const t = await pages(process.argv[5]);
  console.log('主控标签：', m.list.map((x) => x.url.slice(0, 60)));
  console.log('目标标签：', t.list.map((x) => x.url.slice(0, 60)));

  // 主控先打开测试页
  const mPage = m.list.find((x) => /^https?:/.test(x.url)) || m.list[0];
  const { CDP } = require(require('path').join(__dirname, '..', 'lib', 'cdp.js'));
  const mc = new CDP(mPage.webSocketDebuggerUrl);
  await mc.connect(8000);
  await mc.send('Page.enable', {});
  await mc.send('Page.navigate', { url: SRC });
  await wait(1500);

  await api('/api/sync/start', { method: 'POST', body: { master: process.argv[4], targets: [process.argv[5]] } });
  console.log('✓ 同步已开启');
  await wait(1200);

  // 模拟用户点那个 target=_blank 链接
  await mc.send('Runtime.evaluate', {
    expression: "document.getElementById('lnk').click()", userGesture: true, returnByValue: true,
  });
  console.log('✓ 主控点了 target=_blank 链接');

  let after = [];
  for (let i = 0; i < 20; i++) {
    await wait(400);
    after = (await pages(process.argv[5])).list;
    if (after.some((x) => /example\.com/.test(x.url))) break;
  }
  console.log('目标标签（同步后）：', after.map((x) => x.url.slice(0, 70)));
  const hit = after.find((x) => /example\.com/.test(x.url));
  const blanks = after.filter((x) => !x.url || x.url === 'about:blank' || /^(chrome|data):/.test(x.url));
  console.log('\n结果：', hit ? '✓ 目标开到了 example.com（同一地址）' : '✗ 目标没跟上',
    '| 空白/无关标签数 =', blanks.length);

  await api('/api/sync/stop', { method: 'POST' });
  mc.close();
  process.exit(hit && blanks.length === 0 ? 0 : 1);
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });

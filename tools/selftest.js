'use strict';
/**
 * 指纹自检：拉起环境 -> 连 CDP -> 在页面里读真实取值 -> 打印一致性报告
 *
 * 用法：
 *   node tools/selftest.js <环境ID>            读本地画像，不联网
 *   node tools/selftest.js <环境ID> --web       再打开 browserscan 抓结果
 *   node tools/selftest.js --all                对所有环境跑一遍
 */
const { CDP, evaluate } = require('../lib/cdp');
const { envs } = require('../lib/db');

const PORT = process.env.PB_PORT || 50325;
const BASE = `http://127.0.0.1:${PORT}`;

const PROBE = `(async () => {
  const out = {};
  out.webdriver = navigator.webdriver;
  out.language = navigator.language;
  out.languages = navigator.languages;
  out.platform = navigator.platform;
  out.cores = navigator.hardwareConcurrency;
  out.memory = navigator.deviceMemory;
  out.timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  out.tzOffset = new Date().getTimezoneOffset();
  out.screen = screen.width + 'x' + screen.height;
  out.dpr = devicePixelRatio;

  const gl = document.createElement('canvas').getContext('webgl');
  if (gl) {
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    out.glVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    out.glRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
  }

  const hash = () => {
    const c = document.createElement('canvas');
    c.width = 220; c.height = 30;
    const x = c.getContext('2d');
    x.textBaseline = 'top';
    x.font = '14px Arial';
    x.fillStyle = '#f60'; x.fillRect(0, 0, 220, 30);
    x.fillStyle = '#069'; x.fillText('fingerprint', 2, 2);
    const d = x.getImageData(0, 0, 220, 30).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 4) h = ((h << 5) - h + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0;
    return (h >>> 0).toString(16);
  };
  out.canvas1 = hash();
  out.canvas2 = hash();
  return out;
})()`;

async function post(path) {
  const r = await fetch(BASE + path, { method: 'POST' });
  return r.json();
}

async function runOne(envId) {
  const env = envs.get(envId);
  if (!env) throw new Error('环境不存在: ' + envId);

  const started = await post(`/api/envs/${envId}/start`);
  if (!started.ok) throw new Error(started.error || '启动失败');
  const wsUrl = started.data.ws.puppeteer;

  const cdp = new CDP(wsUrl);
  await cdp.connect(8000);

  const { targetInfos = [] } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  if (!page) throw new Error('没有可用的页面');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  await cdp.send('Runtime.enable', {}, sessionId).catch(() => {});

  const r = await evaluate(cdp, sessionId, PROBE);

  if (process.argv.includes('--web')) {
    await cdp.send('Page.navigate', { url: 'https://browserscan.net/zh' }, sessionId).catch(() => {});
    await new Promise((res) => setTimeout(res, 9000));
    r.pageTitle = await evaluate(cdp, sessionId, 'document.title').catch(() => '');
  }

  cdp.close();
  return { env, r };
}

function report(env, r) {
  const rows = [
    ['navigator.webdriver', String(r.webdriver), r.webdriver === false],
    ['语言', `${r.language} [${(r.languages || []).join(',')}]`, r.language === env.lang],
    ['时区', `${r.timezone} (offset ${r.tzOffset})`, r.timezone === env.timezone],
    ['平台', String(r.platform), true],
    ['CPU / 内存', `${r.cores} 核 / ${r.memory} GB`, true],
    ['屏幕', `${r.screen} @${r.dpr}x`, true],
    ['WebGL 渲染器', String(r.glRenderer || '—'), true],
    ['Canvas 稳定性', r.canvas1 === r.canvas2 ? '同一环境两次一致' : `不一致 ${r.canvas1} vs ${r.canvas2}`, r.canvas1 === r.canvas2],
  ];
  if (r.pageTitle !== undefined) rows.push(['browserscan 标题', r.pageTitle || '(空)', !!r.pageTitle]);

  const pass = rows.filter((x) => x[2]).length;
  console.log(`\n环境：${env.name}  (${env.id})`);
  console.log('─'.repeat(76));
  for (const [k, v, ok] of rows) {
    console.log(` ${ok ? '✓' : '✗'} ${k.padEnd(22, ' ')} ${v}`);
  }
  console.log('─'.repeat(76));
  console.log(` ${pass}/${rows.length} 项通过\n`);
  return pass === rows.length;
}

(async () => {
  const args = process.argv.slice(2);
  const ids = args.includes('--all')
    ? envs.list().map((e) => e.id)
    : args.filter((a) => !a.startsWith('--'));

  if (!ids.length) {
    console.log('用法: node tools/selftest.js <环境ID> [--web] | --all');
    process.exit(1);
  }

  let allOk = true;
  for (const id of ids) {
    try {
      const { env, r } = await runOne(id);
      allOk = report(env, r) && allOk;
    } catch (e) {
      allOk = false;
      console.error(`✗ ${id}: ${e.message}`);
    }
  }
  process.exit(allOk ? 0 : 1);
})();

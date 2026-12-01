'use strict';
/**
 * 指纹诊断：把这个环境「页面里到底能看到什么」全部打出来，和画像逐项对照
 *
 * 用法：
 *   node tools/inspect.js <环境ID>          打印后自动停止环境
 *   node tools/inspect.js <环境ID> --keep   打印后保持运行
 *   node tools/inspect.js --new             新建一个临时环境来诊断
 */
const { CDP, evaluate } = require('../lib/cdp');
const { envs, FP_DIR } = require('../lib/db');
const fp = require('../lib/fp');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PB_PORT || 50325;
const BASE = `http://127.0.0.1:${PORT}`;

const PROBE = `(async () => {
  const o = {};
  o.ua         = navigator.userAgent;
  o.platform   = navigator.platform;
  o.vendor     = navigator.vendor;
  o.language   = navigator.language;
  o.languages  = Array.from(navigator.languages || []);
  o.cores      = navigator.hardwareConcurrency;
  o.memory     = navigator.deviceMemory;
  o.webdriver  = navigator.webdriver;
  o.plugins    = navigator.plugins ? navigator.plugins.length : -1;
  o.tz         = Intl.DateTimeFormat().resolvedOptions().timeZone;
  o.tzOffset   = new Date().getTimezoneOffset();
  o.dateString = new Date(1700000000000).toString();
  o.localeString = new Date(1700000000000).toLocaleString('en-US');

  o.screen = {
    w: screen.width, h: screen.height,
    aw: screen.availWidth, ah: screen.availHeight,
    cd: screen.colorDepth, pd: screen.pixelDepth
  };
  o.dpr = devicePixelRatio;
  o.inner = [innerWidth, innerHeight];
  o.outer = [outerWidth, outerHeight];

  // UA-CH
  try {
    if (navigator.userAgentData) {
      o.uaBrands = (navigator.userAgentData.brands || []).map(b => b.brand + ' ' + b.version).join(', ');
      const hi = await navigator.userAgentData.getHighEntropyValues(['platform','platformVersion','architecture','bitness','uaFullVersion']);
      o.uaCH = [hi.platform, hi.platformVersion, hi.architecture, hi.bitness, hi.uaFullVersion].join(' / ');
    } else { o.uaBrands = '(无 userAgentData)'; o.uaCH = ''; }
  } catch (e) { o.uaBrands = 'ERR ' + e.message; }

  // WebGL
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    o.glVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR);
    o.glRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    o.glMaxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  } catch (e) { o.glVendor = 'ERR'; }

  // Canvas
  const canvasHash = () => {
    const c = document.createElement('canvas'); c.width = 220; c.height = 30;
    const x = c.getContext('2d');
    x.textBaseline = 'top'; x.font = '14px Arial';
    x.fillStyle = '#f60'; x.fillRect(0, 0, 220, 30);
    x.fillStyle = '#069'; x.fillText('fingerprint', 2, 2);
    const d = x.getImageData(0, 0, 220, 30).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 4) h = ((h << 5) - h + d[i] + d[i+1] * 3 + d[i+2] * 7) | 0;
    return (h >>> 0).toString(16);
  };
  o.canvas1 = canvasHash();
  o.canvas2 = canvasHash();

  // 字体探测（宽度法：候选字体在前、monospace 兜底）
  const hasFont = (font) => {
    const c = document.createElement('canvas').getContext('2d');
    const text = 'mmmmmmmmmmlli';
    const w = (f) => { c.font = '72px ' + f; return c.measureText(text).width; };
    return w("'" + font + "', monospace") !== w('monospace');
  };
  o.fonts = ['Arial','Calibri','Consolas','Segoe UI','Microsoft YaHei','SimSun','Tahoma','Verdana',
             'Georgia','Times New Roman','Helvetica','Menlo','PingFang SC','SF Pro Text','Noto Sans',
             'Ubuntu','DejaVu Sans','Lucida Console']
            .filter(f => { try { return hasFont(f); } catch { return false; } });

  // Audio 指纹
  try {
    const off = new OfflineAudioContext(1, 44100, 44100);
    const osc = off.createOscillator();
    osc.type = 'triangle'; osc.frequency.value = 10000;
    const comp = off.createDynamicsCompressor();
    osc.connect(comp); comp.connect(off.destination); osc.start(0);
    const buf = await off.startRendering();
    const data = buf.getChannelData(0);
    let sum = 0;
    for (let i = 4500; i < 5000; i++) sum += Math.abs(data[i]);
    o.audio = sum.toFixed(6);
  } catch (e) { o.audio = 'ERR'; }

  return o;
})()`;

async function ensureRunning(id) {
  const st = await (await fetch(`${BASE}/api/v1/browser/status?user_id=${id}`)).json();
  if (st.data && st.data.running) {
    const r = await (await fetch(`${BASE}/api/v1/browser/start?user_id=${id}`)).json();
    return r.data.ws.puppeteer;
  }
  const r = await (await fetch(`${BASE}/api/v1/browser/start?user_id=${id}`)).json();
  if (r.code !== 0) throw new Error(r.msg);
  return r.data.ws.puppeteer;
}

function row(name, expect, actual, ok) {
  const e = String(expect == null ? '' : expect);
  const a = String(actual == null ? '' : actual);
  const mark = ok === null ? '·' : ok ? '✓' : '✗';
  return ` ${mark} ${name.padEnd(20, ' ')} ${e.padEnd(26, ' ')} ${a}`;
}

(async () => {
  const args = process.argv.slice(2);
  const keep = args.includes('--keep');
  let id = args.find((a) => !a.startsWith('--'));

  if (!id || args.includes('--new')) {
    const r = await (await fetch(`${BASE}/api/envs`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '诊断环境', os_family: 'win11', lang: 'en-US', timezone: 'America/New_York' }),
    })).json();
    id = r.data.id;
  }

  const env = envs.get(id);
  if (!env) throw new Error('环境不存在: ' + id);
  const profile = fp.build(env);

  const wsUrl = await ensureRunning(id);
  const cdp = new CDP(wsUrl);
  await cdp.connect(8000);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  const o = await evaluate(cdp, sessionId, PROBE);
  cdp.close();

  const saved = path.join(FP_DIR, id + '.json');
  const snapshot = fs.existsSync(saved) ? JSON.parse(fs.readFileSync(saved, 'utf8')).profile : profile;

  console.log(`\n环境：${env.name}  (${env.id})`);
  console.log(`画像：${profile.osLabel} / ${profile.lang} / ${profile.timezone}\n`);
  console.log(' 项目                 画像期望                     页面实际');
  console.log('─'.repeat(96));
  console.log(row('注入生效', 'true', o.injected, o.injected === true));
  console.log(row('navigator.webdriver', 'false', o.webdriver, o.webdriver === false));
  console.log(row('语言', profile.lang, `${o.language} [${o.languages.join(',')}]`, o.language === profile.lang));
  console.log(row('时区', `${profile.timezone}`, `${o.tz} (offset ${o.tzOffset})`, o.tz === profile.timezone));
  console.log(row('CPU 核数', profile.hardware.cores, o.cores, o.cores === profile.hardware.cores));
  console.log(row('内存 GB', profile.hardware.memory, o.memory, o.memory === profile.hardware.memory));
  console.log(row('平台', profile.platform, o.platform, o.platform === profile.platform));
  console.log(row('屏幕', `${profile.screen.width}x${profile.screen.height}`, `${o.screen.w}x${o.screen.h}`, o.screen.w === profile.screen.width));
  console.log(row('可用屏幕', `${profile.screen.availWidth}x${profile.screen.availHeight}`, `${o.screen.aw}x${o.screen.ah}`, o.screen.aw === profile.screen.availWidth));
  console.log(row('devicePixelRatio', profile.screen.dpr, o.dpr, o.dpr === profile.screen.dpr));
  console.log(row('窗口内尺寸', `≤${profile.window.width}x${profile.window.height}`, `${o.inner[0]}x${o.inner[1]}`, o.inner[0] <= profile.window.width));
  console.log(row('WebGL 渲染器', profile.webgl.renderer.slice(0, 24) + '…', String(o.glRenderer).slice(0, 46), o.glRenderer === profile.webgl.renderer));
  console.log(row('WebGL 厂商', profile.webgl.vendor, o.glVendor, o.glVendor === profile.webgl.vendor));
  console.log(row('Canvas 稳定', '同环境两次一致', o.canvas1 === o.canvas2 ? `${o.canvas1} = ${o.canvas2}` : `${o.canvas1} ≠ ${o.canvas2}`, o.canvas1 === o.canvas2));
  console.log('─'.repeat(96));
  console.log(' 以下为「未伪装」项，用来判断真实泄漏面：');
  console.log(`   UA           ${o.ua}`);
  console.log(`   UA-CH        ${o.uaBrands}${o.uaCH ? '  |  ' + o.uaCH : ''}`);
  console.log(`   插件数       ${o.plugins}`);
  console.log(`   Date.toString  ${o.dateString}   ← 时区名和偏移是否一致`);
  console.log(`   toLocaleString ${o.localeString}`);
  console.log(`   Audio 指纹   ${o.audio}`);
  console.log(`   检测到的字体 ${o.fonts.join(', ')}`);
  console.log(`   画像声明字体 ${profile.fonts.slice(0, 10).join(', ')} …（未生效，仅记录）`);
  console.log('');

  if (!keep) {
    await fetch(`${BASE}/api/v1/browser/stop?user_id=${id}`);
    console.log('（环境已停止，加 --keep 可保留窗口）\n');
  }
})().catch((e) => { console.error('诊断失败：' + e.message); process.exit(1); });

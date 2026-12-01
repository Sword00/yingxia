'use strict';
/**
 * 实时指纹：连上正在运行的浏览器，读它「真正报出来」的指纹
 * 用来核对生成画像和实际值是否一致（比如代理地区换了、时区没跟上）
 */
const { CDP } = require('./cdp');
const launcher = require('./launcher');
const fp = require('./fp');

const PROBE = `(async () => {
  const o = {};
  o.ua = navigator.userAgent;
  o.platform = navigator.platform;
  o.lang = navigator.language;
  o.langs = Array.from(navigator.languages || []);
  o.cores = navigator.hardwareConcurrency;
  o.memory = navigator.deviceMemory;
  o.tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  o.tzOffset = new Date().getTimezoneOffset();
  o.screen = screen.width + 'x' + screen.height;
  o.dpr = devicePixelRatio;
  o.webdriver = navigator.webdriver;
  o.brands = navigator.userAgentData ? navigator.userAgentData.brands.map(b => b.brand + ' ' + b.version).join(' | ') : '';
  try {
    const gl = document.createElement('canvas').getContext('webgl');
    const ext = gl && gl.getExtension('WEBGL_debug_renderer_info');
    o.glVendor = ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : '';
    o.glRenderer = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
  } catch (e) { o.glRenderer = 'ERR'; }
  try {
    const c = document.createElement('canvas'); c.width = 220; c.height = 30;
    const x = c.getContext('2d'); x.textBaseline = 'top'; x.font = '14px Arial';
    x.fillStyle = '#f60'; x.fillRect(0, 0, 220, 30);
    x.fillStyle = '#069'; x.fillText('fingerprint', 2, 2);
    const d = x.getImageData(0, 0, 220, 30).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 4) h = ((h << 5) - h + d[i] + d[i + 1] * 3 + d[i + 2] * 7) | 0;
    o.canvas = (h >>> 0).toString(16);
  } catch (e) { o.canvas = 'ERR'; }
  return o;
})()`;

let cache = { at: 0, data: null };
const TTL = 8000;

async function probeOne(wsUrl) {
  const cdp = new CDP(wsUrl);
  await cdp.connect(5000);
  try {
    const { targetInfos = [] } = await cdp.send('Target.getTargets');
    const page = targetInfos.find((t) => t.type === 'page');
    if (!page) throw new Error('没有可用页面');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    const r = await cdp.send('Runtime.evaluate', {
      expression: PROBE, returnByValue: true, awaitPromise: true,
    }, sessionId, 8000);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || '页面执行出错');
    return r.result.value || {};
  } finally {
    try { cdp.close(); } catch {}
  }
}

/** 采集所有运行中环境的实时指纹（带 8 秒缓存） */
async function snapshot(force) {
  if (!force && cache.data && Date.now() - cache.at < TTL) return cache.data;

  const ids = [...launcher.running.keys()];
  const out = [];
  const queue = ids.slice();

  const worker = async () => {
    while (queue.length) {
      const id = queue.shift();
      const s = launcher.running.get(id);
      if (!s) continue;
      const env = require('./db').envs.get(id);
      const expect = env ? fp.build(env) : null;
      try {
        const live = await probeOne(s.wsUrl);
        const diffs = [];
        if (expect) {
          if (live.tz && expect.timezone && live.tz !== expect.timezone) diffs.push('时区');
          if (live.lang && expect.lang && live.lang !== expect.lang) diffs.push('语言');
          if (live.cores && expect.hardware && live.cores !== expect.hardware.cores) diffs.push('CPU');
        }
        out.push({
          env_id: id,
          name: env ? env.name : id,
          ok: true,
          live,
          expect: expect ? {
            os: expect.osLabel, lang: expect.lang, timezone: expect.timezone,
            cores: expect.hardware.cores, memory: expect.hardware.memory,
            screen: expect.screen.width + 'x' + expect.screen.height,
          } : null,
          diffs,
        });
      } catch (e) {
        out.push({
          env_id: id,
          name: env ? env.name : id,
          ok: false,
          error: e.message,
          expect: expect ? { os: expect.osLabel, lang: expect.lang, timezone: expect.timezone } : null,
        });
      }
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);

  out.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  cache = { at: Date.now(), data: out };
  return out;
}

module.exports = { snapshot };

'use strict';
/**
 * 版本检查：从版本服务器拉 latest.json，和本地版本比
 *
 * 清单格式（放服务器上，例如 http://8.210.126.54/fp/latest.json）：
 *   { "version":"0.9.10", "url":"http://8.210.126.54/fp/fp-0.9.10.zip",
 *     "size":233000000, "sha256":"…", "notes":"更新说明", "date":"2026-11-29" }
 */
const http = require('http');
const https = require('https');
const { settings } = require('./db');
const updater = require('./updater');

// 自己的域名当主入口（国内快、有 https），GitHub 当第二来源
const GH_MANIFEST = 'https://raw.githubusercontent.com/Sword00/yingxia/main/latest.json';
const MIRROR_MANIFEST = 'https://yx.zyxinxi.com/fp/latest.json';
const DEFAULT_MANIFEST = MIRROR_MANIFEST;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) FingerprintWorkbench';

function manifestUrl() {
  return String(settings.get('update.manifest', DEFAULT_MANIFEST) || DEFAULT_MANIFEST).trim();
}

/** 依次尝试的清单地址：设置里那个 → GitHub → 自家镜像 */
function manifestUrls() {
  const list = [manifestUrl(), MIRROR_MANIFEST, GH_MANIFEST];
  return list.filter((x, i) => x && list.indexOf(x) === i);
}

/** 语义化版本比较：a>b 返回 1 */
function cmp(a, b) {
  const pa = String(a || '0').split('.').map((x) => Number(x) || 0);
  const pb = String(b || '0').split('.').map((x) => Number(x) || 0);
  for (let i = 0; i < 3; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

function getText(url, { timeoutMs = 8000, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      headers: { 'User-Agent': UA, Accept: 'application/json,*/*' },
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location && redirects > 0) {
        res.resume();
        resolve(getText(new URL(res.headers.location, url).toString(), { timeoutMs, redirects: redirects - 1 }));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        if (status !== 200) return reject(new Error('HTTP ' + status));
        resolve(Buffer.concat(chunks).toString('utf8'));
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    req.end();
  });
}

let cache = { at: 0, value: null };
const TTL = 10 * 60 * 1000;   // 10 分钟内不重复问服务器

async function check(force = false, runningVersion = '') {
  // 以「正在运行的版本」为准（磁盘上的 package.json 可能刚被同步过还没重启）
  const current = runningVersion || updater.currentVersion();
  if (!force && cache.value && Date.now() - cache.at < TTL) return cache.value;

  let value;
  try {
    let m = null, usedUrl = '';
    let lastErr = null;
    for (const u of manifestUrls()) {
      try {
        const text = await getText(u);
        const parsed = JSON.parse(text);
        if (!parsed || !/^\d+\.\d+\.\d+$/.test(String(parsed.version || ''))) throw new Error('清单里没有合法版本号');
        m = parsed; usedUrl = u; break;
      } catch (e) { lastErr = e; }
    }
    if (!m) throw lastErr || new Error('没有可用的清单地址');
    if (!m || !/^\d+\.\d+\.\d+$/.test(String(m.version || ''))) throw new Error('清单里没有合法版本号');
    value = {
      ok: true,
      current,
      latest: String(m.version),
      hasUpdate: cmp(m.version, current) > 0,
      url: String(m.url || ''),
      urls: Array.isArray(m.urls) ? m.urls.map(String) : [],
      size: Number(m.size) || 0,
      sha256: String(m.sha256 || ''),
      notes: String(m.notes || ''),
      date: String(m.date || ''),
      manifest: usedUrl,
      // 增量包：只含程序文件，内核没变时下这个就够
      patch_url: String(m.patch_url || ''),
      patch_urls: Array.isArray(m.patch_urls) ? m.patch_urls.map(String) : [],
      patch_size: Number(m.patch_size) || 0,
      patch_sha256: String(m.patch_sha256 || ''),
      kernel: String(m.kernel || ''),
      checkedAt: Date.now(),
    };
  } catch (e) {
    value = { ok: false, current, error: e.message, manifest: manifestUrl(), checkedAt: Date.now() };
  }
  cache = { at: Date.now(), value };
  return value;
}

function invalidate() { cache = { at: 0, value: null }; }

module.exports = { check, invalidate, cmp, manifestUrl, manifestUrls, DEFAULT_MANIFEST, GH_MANIFEST, MIRROR_MANIFEST };

'use strict';
/**
 * 插件（Chrome 扩展）仓库
 *
 * 为什么需要它：这版内核（ungoogled Chromium）关掉了 `--load-extension` 和外部扩展安装，
 * 但 CDP 的 `Extensions.loadUnpacked` 还能用（走 pipe 通道）。所以插件以「解包目录」的形式
 * 存在 data/extensions/<id>/，启动环境时由 launcher 通过 CDP 装进去。
 *
 * 安装来源两种：
 *   1. Chrome 商店 ID（运行时从商店下载 CRX，不随包分发，合规）
 *   2. 上传 CRX / ZIP（解包扩展目录打成的 zip 也行）
 */
const fs = require('fs');
const path = require('path');
const { EXT_DIR, extensions, uid } = require('./db');
const { readZip, crxToZip, safeJoin } = require('./zipread');

/** 商店下载地址（和 Chrome 自己用的同一个更新服务） */
function storeUrl(storeId) {
  const id = String(storeId || '').trim();
  if (!/^[a-p]{32}$/.test(id)) throw new Error('商店 ID 格式不对（应为 32 位小写字母 a-p）');
  const q = [
    'response=redirect', 'os=win', 'arch=x86-64', 'os_arch=x86-64', 'nacl_arch=x86-64',
    'prod=chromiumcrx', 'prodchannel=unknown', 'prodversion=148.0.0.0',
    'acceptformat=crx2,crx3', 'x=' + encodeURIComponent('id=' + id + '&uc'),
  ].join('&');
  return 'https://clients2.google.com/service/update2/crx?' + q;
}

/** 从商店 ID 里抠出来（用户可能直接粘商店链接） */
function parseStoreId(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/([a-p]{32})/);
  return m ? m[1] : '';
}

/* ---------------- manifest ---------------- */
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/** 解析 __MSG_xxx__ 形式的名称（扩展的 name/description 都是本地化 key） */
function localize(dir, manifest, value) {
  const m = /^__MSG_(.+)__$/.exec(String(value || ''));
  if (!m) return value || '';
  const key = m[1];
  const locales = [];
  const dl = manifest.default_locale;
  // 优先中文（用户看的是中文界面），再退默认语言
  for (const l of ['zh_CN', 'zh', dl]) if (l && !locales.includes(l)) locales.push(l);
  for (const l of locales) {
    const j = readJson(path.join(dir, '_locales', l, 'messages.json'));
    if (j && j[key] && j[key].message) return j[key].message;
  }
  return key;
}

/* ---------------- 安装 ---------------- */
function writeFiles(root, files) {
  let bytes = 0;
  for (const f of files) {
    const abs = safeJoin(root, f.name);
    if (!abs) throw new Error('压缩包里有非法路径：' + f.name);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, f.data);
    bytes += f.data.length;
  }
  return bytes;
}

/**
 * @param {Buffer} buf   CRX 或 ZIP
 * @param {{source?:string, storeId?:string, name?:string}} meta
 */
function installFromBuffer(buf, meta = {}) {
  const zip = crxToZip(buf);
  let files = readZip(zip);

  // 有的包外面套了一层目录（extension/manifest.json）：找出公共前缀并剥掉
  const hasRootManifest = files.some((f) => f.name === 'manifest.json');
  if (!hasRootManifest) {
    const withManifest = files.filter((f) => /(^|\/)manifest\.json$/.test(f.name));
    if (withManifest.length === 1) {
      const prefix = withManifest[0].name.slice(0, -'manifest.json'.length);
      files = files
        .filter((f) => f.name.startsWith(prefix))
        .map((f) => ({ ...f, name: f.name.slice(prefix.length) }));
    }
  }
  if (!files.some((f) => f.name === 'manifest.json')) {
    throw new Error('压缩包里找不到 manifest.json（不是 Chrome 扩展）');
  }

  const id = uid('x_');
  const tmp = path.join(EXT_DIR, '.tmp-' + id);
  const dir = path.join(EXT_DIR, id);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  let size = 0;
  try {
    size = writeFiles(tmp, files);
    const manifest = readJson(path.join(tmp, 'manifest.json'));
    if (!manifest || !manifest.name) throw new Error('manifest.json 解析失败');
    fs.renameSync(tmp, dir);
    // 名字优先用 manifest 里的（会做本地化），上传时的文件名只作兜底
    const name = localize(dir, manifest, manifest.name) || meta.name || '未命名插件';
    const row = extensions.create({
      id,
      name,
      version: String(manifest.version || ''),
      source: meta.source || 'upload',
      store_id: meta.storeId || '',
      dir: id,
      size,
      enabled: 1,
    });
    return row;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

async function installFromStore(input) {
  const storeId = parseStoreId(input);
  if (!storeId) throw new Error('请填写 Chrome 商店 ID 或商店链接');
  const res = await fetch(storeUrl(storeId), {
    redirect: 'follow',
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36' },
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) throw new Error('商店下载失败：HTTP ' + res.status + '（可能需要能访问 Chrome 商店的网络）');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 1024) throw new Error('商店返回的内容太小，可能不是扩展包');
  return installFromBuffer(buf, { source: 'store', storeId });
}

/* ---------------- 查询 / 删除 ---------------- */
function dirOf(row) {
  return path.join(EXT_DIR, row.dir || row.id);
}

/** 给 launcher 用：只返回启用的 */
function enabledForLaunch() {
  return extensions.list()
    .filter((e) => e.enabled === 1 && fs.existsSync(path.join(dirOf(e), 'manifest.json')))
    .map((e) => ({ id: e.id, name: e.name, dir: dirOf(e) }));
}

function remove(id) {
  const row = extensions.get(id);
  if (!row) return false;
  try { fs.rmSync(dirOf(row), { recursive: true, force: true }); } catch { /* 目录删不掉也把记录删掉 */ }
  extensions.remove(id);
  return true;
}

/** 给界面用：附带「目录还在不在」 */
function listOut() {
  return extensions.list().map((e) => ({
    id: e.id,
    name: e.name,
    version: e.version,
    source: e.source,
    store_id: e.store_id,
    size: e.size,
    enabled: e.enabled === 1,
    created_at: e.created_at,
    ok: fs.existsSync(path.join(dirOf(e), 'manifest.json')),
  }));
}

module.exports = {
  installFromBuffer, installFromStore, parseStoreId, storeUrl,
  enabledForLaunch, remove, dirOf, listOut,
};

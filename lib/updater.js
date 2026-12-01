'use strict';
/**
 * 软件更新：把「影匣-vX.Y.Z-绿色版.zip」直接应用到自己身上
 *
 * 规则：
 *   · 只覆盖程序文件（server.js / lib / public / exe / 说明文档…），**永远不动 data/**
 *   · 覆盖前把将被替换的小文件备份到 data/_backup/<旧版本>-<时间>/，可以一键回滚
 *   · 内核（kernel/）只在版本不同时更新，runtime/ 只在缺失或大小不同时更新
 *   · 应用完由调用方退出进程，启动器的看门狗会把新版本拉起来
 */
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./db');
const { readZip, safeJoin } = require('./zipread');

// PB_APP_ROOT 只用于测试（指向一个假的程序目录），正常运行就是软件自己的目录
const APP_ROOT = process.env.PB_APP_ROOT ? path.resolve(process.env.PB_APP_ROOT) : path.resolve(__dirname, '..');

/** 程序文件：这些允许被更新包覆盖 */
const PROGRAM_PREFIX = [
  'server.js',
  'package.json',
  'README.md',
  'THIRD_PARTY_NOTICES.md',
  '使用说明.txt',
  'FingerprintBrowser.exe',
  'SyncAgent.exe',
  'Microsoft.Web.WebView2.Core.dll',
  'Microsoft.Web.WebView2.WinForms.dll',
  'WebView2Loader.dll',
];
const PROGRAM_DIRS = ['lib/', 'public/'];

function isProgramFile(name) {
  if (PROGRAM_PREFIX.includes(name)) return true;
  return PROGRAM_DIRS.some((d) => name.startsWith(d));
}

function currentVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version; } catch { return '?'; }
}

/** 去掉 zip 外面那层 FingerprintBrowser/ */
function normalize(files) {
  const norm = files.map((f) => ({ ...f, name: f.name.replace(/\\/g, '/') }));
  if (norm.some((f) => f.name === 'package.json')) return norm;
  // 常见布局：FingerprintBrowser/package.json
  const pkg = norm.find((f) => f.name.endsWith('/package.json') && f.name.split('/').length === 2);
  if (!pkg) return norm;
  const prefix = pkg.name.slice(0, -'package.json'.length);
  return norm
    .filter((f) => f.name.startsWith(prefix))
    .map((f) => ({ ...f, name: f.name.slice(prefix.length) }))
    .filter((f) => f.name);
}

/**
 * @param {string} zipPath 上传落盘的 zip 路径
 * @returns {{from:string, to:string, files:number, kernel:boolean, backup:string|null}}
 */
function apply(zipPath) {
  const buf = fs.readFileSync(zipPath);
  let files;
  try { files = normalize(readZip(buf)); } catch (e) { throw new Error('更新包解不开：' + e.message); }

  const pkg = files.find((f) => f.name === 'package.json');
  if (!pkg || !files.some((f) => f.name === 'server.js') || !files.some((f) => f.name === 'lib/api.js')) {
    throw new Error('这不像本软件的更新包（缺 package.json / server.js / lib/api.js）');
  }
  let next;
  try { next = JSON.parse(pkg.data.toString('utf8')).version; } catch { throw new Error('更新包里的 package.json 解析失败'); }
  if (!/^\d+\.\d+\.\d+$/.test(next || '')) throw new Error('更新包版本号不合法：' + next);

  const from = currentVersion();
  if (next === from) throw new Error('更新包版本和当前一样（v' + from + '），不用更新');

  // 内核要不要一起更新：看 BUILD_INFO.json 里的版本
  let kernelChanged = false;
  const localInfo = path.join(APP_ROOT, 'kernel', 'BUILD_INFO.json');
  const zipInfo = files.find((f) => f.name === 'kernel/BUILD_INFO.json');
  if (zipInfo) {
    let local = null, remote = null;
    try { local = JSON.parse(fs.readFileSync(localInfo, 'utf8')).version; } catch {}
    try { remote = JSON.parse(zipInfo.data.toString('utf8')).version; } catch {}
    kernelChanged = !!(remote && remote !== local);
  }

  // 备份目录（只备份会被覆盖的小文件，内核太大不备份）
  const backup = path.join(DATA_DIR, '_backup', from + '-' + Date.now());
  let backupUsed = false;
  let written = 0;
  const skipped = [];

  /** 运行中的 exe 不能直接覆盖：先改名再写（Windows 允许重命名正在运行的 exe） */
  function writeFile(abs, data) {
    try {
      fs.writeFileSync(abs, data);
      return true;
    } catch (e) {
      if (e.code !== 'EBUSY' && e.code !== 'EPERM' && e.code !== 'EACCES') throw e;
      const aside = abs + '.old-' + Date.now();
      try {
        fs.renameSync(abs, aside);
        fs.writeFileSync(abs, data);
        try { fs.unlinkSync(aside); } catch { /* 下次启动再删 */ }
        return true;
      } catch {
        return false;
      }
    }
  }

  for (const f of files) {
    const name = f.name;
    const isKernel = name.startsWith('kernel/');
    const isRuntime = name.startsWith('runtime/');
    if (!isProgramFile(name) && !isKernel && !isRuntime) continue;
    if (isKernel && !kernelChanged) continue;

    const abs = safeJoin(APP_ROOT, name);
    if (!abs) throw new Error('更新包里有非法路径：' + name);

    if (isRuntime && fs.existsSync(abs) && fs.statSync(abs).size === f.data.length) continue; // 运行时没变，省得拷 95MB

    // 备份
    if (!isKernel && !isRuntime && fs.existsSync(abs) && fs.statSync(abs).size < 5 * 1024 * 1024) {
      const b = path.join(backup, name);
      try { fs.mkdirSync(path.dirname(b), { recursive: true }); fs.copyFileSync(abs, b); backupUsed = true; } catch {}
    }

    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (writeFile(abs, f.data)) written++;
    else skipped.push(name);
  }

  return {
    from,
    to: next,
    files: written,
    kernel: kernelChanged,
    backup: backupUsed ? backup : null,
    skipped,
  };
}

/** 回滚到最近一次更新的备份 */
function rollback() {
  const root = path.join(DATA_DIR, '_backup');
  if (!fs.existsSync(root)) throw new Error('没有可回滚的备份');
  // 备份目录名是「<旧版本>-<时间戳>」，不能直接按名字排序：那是字典序，
  // '0.9.9-…' 会排在 '0.9.25-…' 之后，取末尾那个反而回到更旧的版本。
  // 按名字末尾的时间戳取最大；万一名字不合规范，退回到目录修改时间。
  const dirs = [];
  for (const name of fs.readdirSync(root)) {
    const abs = path.join(root, name);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isDirectory()) continue;
    const m = /-(\d+)$/.exec(name);
    dirs.push({ name, at: m ? Number(m[1]) : st.mtimeMs });
  }
  if (!dirs.length) throw new Error('没有可回滚的备份');
  dirs.sort((a, b) => a.at - b.at);
  const picked = dirs[dirs.length - 1];
  const latest = path.join(root, picked.name);
  let n = 0;
  (function walk(d, rel) {
    for (const name of fs.readdirSync(d)) {
      const abs = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (fs.statSync(abs).isDirectory()) walk(abs, r);
      else {
        const target = safeJoin(APP_ROOT, r);
        if (!target) continue;
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.copyFileSync(abs, target);
        n++;
      }
    }
  })(latest, '');
  return { restored: n, from: picked.name };
}

module.exports = { apply, rollback, currentVersion, APP_ROOT };

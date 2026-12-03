'use strict';
/**
 * 构建脚本：源码 → dist/FingerprintBrowser → 绿色版 zip
 *
 *   node tools/build.js version 0.7.8     # 升版本（package.json + lib/api.js + README）
 *   node tools/build.js sync              # 同步源码到 dist（含 使用说明.txt 渲染、kernel/LICENSE）
 *   node tools/build.js exe               # 编译启动器 FingerprintBrowser.exe + SyncAgent.exe
 *   node tools/build.js check             # 语法 + 一致性 + 包体检
 *   node tools/build.js zip               # 打包 dist/影匣-v<版本>-绿色版.zip
 *   node tools/build.js all               # sync → exe → check → zip（发布用）
 *
 * 选项：
 *   --dry-run   只打印将要做什么，不写文件
 *   --no-zip    all 时跳过打包
 *   --force     有文件缺失也继续（默认直接报错退出）
 *   --level N   zip 压缩级别 0-9（默认 6）
 *
 * 设计约定（改这个脚本前先看）：
 *   1. dist/FingerprintBrowser 是「可运行目录」，data/ 里是用户真实数据（环境/Cookie/日志）。
 *      同步只覆盖程序文件，**永远不动 data/**。
 *   2. 打包只收程序文件，排除 data/、kernel-150-bak/（旧内核备份）和旧 zip。
 *   3. dist 里的 runtime/node.exe 是随包运行时（v26），不要用当前进程的 node 覆盖它。
 *   4. 版本号只有一个来源：package.json；其余位置由 version 命令改写。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { createZip } = require('./zip');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist', 'FingerprintBrowser');
const DIST_PARENT = path.join(ROOT, 'dist');
const PKG = path.join(ROOT, 'package.json');
// 产品显示名（打包文件名、控制台标题都用它）
const PRODUCT = (() => { try { return JSON.parse(fs.readFileSync(PKG, 'utf8')).displayName || '影匣'; } catch { return '影匣'; } })();

const argv = process.argv.slice(2);
const cmd = (argv[0] || 'help').toLowerCase();
const flag = (name) => argv.includes('--' + name);
const optVal = (name, def) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
};
const DRY = flag('dry-run');
const FORCE = flag('force');

/* ---------------- 小工具 ---------------- */
const c = {
  ok: (s) => `\x1b[32m✓\x1b[0m ${s}`,
  bad: (s) => `\x1b[31m✗\x1b[0m ${s}`,
  warn: (s) => `\x1b[33m!\x1b[0m ${s}`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  head: (s) => `\n\x1b[1m${s}\x1b[0m`,
};
const mb = (n) => (n / 1024 / 1024).toFixed(1) + ' MB';
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

function pkgVersion() {
  return readJson(PKG).version;
}

/** 按数字比较版本号（0.9.9 < 0.9.25，不能按字典序） */
function cmpVersion(a, b) {
  const x = String(a).split('.').map(Number);
  const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

function walk(dir, rel = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name);
    const r = rel ? rel + '/' + name : name;
    if (fs.statSync(abs).isDirectory()) out.push(...walk(abs, r));
    else out.push({ name: r, abs });
  }
  return out;
}

function ensureDir(dir) {
  if (!DRY) fs.mkdirSync(dir, { recursive: true });
}

function copyFile(src, dst) {
  if (!fs.existsSync(src)) throw new Error('源文件不存在：' + src);
  if (DRY) { console.log(c.dim(`  [dry] ${path.relative(ROOT, src)} → ${path.relative(ROOT, dst)}`)); return; }
  ensureDir(path.dirname(dst));
  fs.copyFileSync(src, dst);
}

/* ---------------- 同步清单 ----------------
 * 只同步「程序本体」，不碰 data / kernel（LICENSE 除外）/ runtime / 各 DLL。
 */
const SYNC_FILES = [
  'server.js',
  'package.json',
  'README.md',
  'THIRD_PARTY_NOTICES.md',
];
const SYNC_DIRS = ['lib', 'public'];
const SYNC_EXT = new Set(['.js', '.html', '.css']);
const SYNC_BINS = [['build/SyncAgent.exe', 'SyncAgent.exe']];

/* ---------------- 使用说明.txt 模板 ---------------- */
function renderGuide() {
  const tpl = path.join(ROOT, 'build', '使用说明.txt');
  if (!fs.existsSync(tpl)) {
    console.log(c.warn('没有 build/使用说明.txt 模板，跳过生成'));
    return null;
  }
  const kernelInfo = fs.existsSync(path.join(ROOT, 'kernel', 'BUILD_INFO.json'))
    ? readJson(path.join(ROOT, 'kernel', 'BUILD_INFO.json'))
    : {};
  const text = fs.readFileSync(tpl, 'utf8')
    .replace(/\{\{VERSION\}\}/g, pkgVersion())
    .replace(/\{\{KERNEL_VERSION\}\}/g, kernelInfo.version || '未知')
    .replace(/\{\{DATE\}\}/g, new Date().toISOString().slice(0, 10));
  const dst = path.join(DIST, '使用说明.txt');
  if (DRY) { console.log(c.dim('  [dry] 渲染 使用说明.txt')); return dst; }
  ensureDir(DIST);
  fs.writeFileSync(dst, text, 'utf8');
  return dst;
}

/* ---------------- 1. 版本 ---------------- */
function cmdVersion() {
  const next = argv[1];
  if (!/^\d+\.\d+\.\d+$/.test(next || '')) {
    console.error('用法：node tools/build.js version 0.7.8');
    process.exit(1);
  }
  const old = pkgVersion();
  const targets = [];

  // package.json
  const pkgText = fs.readFileSync(PKG, 'utf8');
  targets.push([PKG, pkgText.replace(/("version"\s*:\s*")[^"]+(")/, `$1${next}$2`)]);

  // lib/api.js
  const apiPath = path.join(ROOT, 'lib', 'api.js');
  const apiText = fs.readFileSync(apiPath, 'utf8');
  if (/const VERSION = '[^']+'/.test(apiText)) {
    targets.push([apiPath, apiText.replace(/(const VERSION = ')[^']+(')/, `$1${next}$2`)]);
  }

  // README 的「当前版本」行
  const readmePath = path.join(ROOT, 'README.md');
  if (fs.existsSync(readmePath)) {
    const readme = fs.readFileSync(readmePath, 'utf8');
    if (/^当前版本：/m.test(readme)) {
      targets.push([readmePath, readme.replace(/^当前版本：.*$/m, `当前版本：${next}`)]);
    }
  }

  console.log(c.head(`版本 ${old} → ${next}`));
  for (const [file, text] of targets) {
    if (DRY) { console.log(c.dim(`  [dry] ${path.relative(ROOT, file)}`)); continue; }
    fs.writeFileSync(file, text, 'utf8');
    console.log(c.ok(path.relative(ROOT, file)));
  }
  console.log(c.dim('\n接着跑：node tools/build.js all'));
}

/* ---------------- 2. 同步 ---------------- */
function cmdSync() {
  const version = pkgVersion();
  console.log(c.head(`同步源码 → dist/FingerprintBrowser（v${version}）`));
  if (!fs.existsSync(DIST)) {
    console.log(c.warn('dist/FingerprintBrowser 不存在，将新建（kernel/ 和 runtime/ 需要自己放进去）'));
  }
  ensureDir(DIST);

  let copied = 0;

  for (const rel of SYNC_FILES) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) { console.log(c.warn(`缺少 ${rel}，跳过`)); continue; }
    copyFile(src, path.join(DIST, rel));
    copied++;
  }

  for (const dir of SYNC_DIRS) {
    const srcDir = path.join(ROOT, dir);
    const files = walk(srcDir).filter((f) => SYNC_EXT.has(path.extname(f.name).toLowerCase()));
    for (const f of files) {
      copyFile(f.abs, path.join(DIST, dir, f.name));
      copied++;
    }
    // 清掉 dist 里源码已经删掉的文件，避免旧文件残留（只清这两个目录）
    const dstDir = path.join(DIST, dir);
    if (!DRY && fs.existsSync(dstDir)) {
      const keep = new Set(files.map((f) => f.name));
      for (const old of walk(dstDir)) {
        if (!SYNC_EXT.has(path.extname(old.name).toLowerCase())) continue;
        if (!keep.has(old.name)) {
          fs.unlinkSync(old.abs);
          console.log(c.warn(`删除已不存在的 ${dir}/${old.name}`));
        }
      }
    }
  }

  for (const [srcRel, dstName] of SYNC_BINS) {
    const src = path.join(ROOT, srcRel);
    if (!fs.existsSync(src)) { console.log(c.warn(`缺少 ${srcRel}（先跑 node tools/build.js exe）`)); continue; }
    copyFile(src, path.join(DIST, dstName));
    copied++;
  }

  // 内核许可证：BSD-3 要求随二进制一起分发
  const licSrc = path.join(ROOT, 'kernel', 'LICENSE');
  const licDst = path.join(DIST, 'kernel', 'LICENSE');
  if (fs.existsSync(licSrc)) {
    copyFile(licSrc, licDst);
    copied++;
  } else if (!fs.existsSync(licDst)) {
    console.log(c.warn('kernel/LICENSE 缺失：BSD-3 要求随内核分发许可证，请把上游 LICENSE 放到 kernel/ 下'));
  }

  renderGuide();

  console.log(c.ok(`已同步 ${copied} 个文件`));
  console.log(c.dim('提示：服务正在运行时改动不会生效，需要重启（关掉软件窗口再打开即可）。'));
}

/* ---------------- 3. 编译 exe ---------------- */
function findCsc() {
  const roots = [process.env.WINDIR || 'C:\\Windows'];
  const cands = [];
  for (const r of roots) {
    for (const fw of ['Framework64', 'Framework']) {
      cands.push(path.join(r, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe'));
    }
  }
  return cands.find((p) => fs.existsSync(p)) || null;
}

function findWebView2Sdk() {
  const dirs = [path.join(ROOT, 'build', 'webview2'), DIST];
  for (const d of dirs) {
    const core = path.join(d, 'Microsoft.Web.WebView2.Core.dll');
    const win = path.join(d, 'Microsoft.Web.WebView2.WinForms.dll');
    if (fs.existsSync(core) && fs.existsSync(win)) return { dir: d, core, win };
  }
  return null;
}

function runCsc(csc, args, label) {
  const r = spawnSync(csc, args, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  const out = ((r.stdout || '') + (r.stderr || '')).trim();
  if (r.status !== 0) {
    console.log(c.bad(`${label} 编译失败`));
    if (out) console.log(out);
    throw new Error(label + ' 编译失败');
  }
  const warnLines = out.split(/\r?\n/).filter((l) => /warning/i.test(l));
  console.log(c.ok(`${label} 编译通过${warnLines.length ? `（${warnLines.length} 条警告）` : ''}`));
  if (warnLines.length) warnLines.slice(0, 5).forEach((l) => console.log(c.dim('  ' + l.trim())));
}

/** 文件是否被别的进程占用（Windows 上运行中的 exe 无法覆盖） */
function fileLocked(file) {
  try {
    const fd = fs.openSync(file, 'r+');
    fs.closeSync(fd);
    return false;
  } catch {
    return true;
  }
}

/**
 * 编译一个 exe，并处理「正在运行」的情况：
 *   - 被占用但已经比源码新 → 说明源码没改过，直接跳过（不必为了打包去关软件）
 *   - 被占用且比源码旧 → 明确报错，让用户关掉窗口
 */
function compileExe(csc, { outFile, srcFile, args, label }) {
  if (DRY) { console.log(c.dim(`  [dry] ${label} → ${path.relative(ROOT, outFile)}`)); return; }
  if (fs.existsSync(outFile) && fileLocked(outFile)) {
    const upToDate = fs.statSync(outFile).mtimeMs >= fs.statSync(srcFile).mtimeMs;
    if (upToDate) {
      console.log(c.warn(`${label} 正在运行，且已是最新编译 —— 跳过（要重新编译请先关掉它）`));
      return;
    }
    throw new Error(
      `${label} 正在运行，输出文件被占用，无法编译。\n`
      + '请先关闭软件窗口（或结束 FingerprintBrowser.exe）再执行 exe / all。',
    );
  }
  runCsc(csc, args, label);
}

function cmdExe() {
  console.log(c.head('编译启动器'));
  const csc = findCsc();
  if (!csc) throw new Error('找不到 csc.exe（.NET Framework 4.x 未安装？）');
  console.log(c.dim('  csc: ' + csc));

  const sdk = findWebView2Sdk();
  if (!sdk) {
    throw new Error(
      '找不到 WebView2 托管 DLL。请把 Microsoft.Web.WebView2.Core.dll / .WinForms.dll / WebView2Loader.dll\n'
      + '放到 build/webview2/（或保留 dist 里已有的三个文件）后重试。',
    );
  }
  console.log(c.dim('  WebView2 SDK: ' + path.relative(ROOT, sdk.dir)));

  const exeOut = path.join(DIST, 'FingerprintBrowser.exe');
  ensureDir(DIST);
  compileExe(csc, {
    outFile: exeOut,
    srcFile: path.join(ROOT, 'build', 'Launcher.cs'),
    label: 'FingerprintBrowser.exe',
    args: [
      '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
      '/out:' + exeOut,
      '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
      '/r:' + sdk.core, '/r:' + sdk.win,
      path.join(ROOT, 'build', 'Launcher.cs'),
    ],
  });

  // 同步代理（整窗同步边框）：先编译到 build/，再拷进 dist
  const agentOut = path.join(ROOT, 'build', 'SyncAgent.exe');
  compileExe(csc, {
    outFile: agentOut,
    srcFile: path.join(ROOT, 'build', 'SyncAgent.cs'),
    label: 'SyncAgent.exe',
    args: [
      '/nologo', '/target:winexe', '/platform:x64', '/optimize+',
      '/out:' + agentOut,
      '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
      path.join(ROOT, 'build', 'SyncAgent.cs'),
    ],
  });
  if (!DRY && fs.existsSync(agentOut)) {
    const dst = path.join(DIST, 'SyncAgent.exe');
    if (!(fs.existsSync(dst) && fileLocked(dst) && fs.statSync(dst).size === fs.statSync(agentOut).size)) {
      try { fs.copyFileSync(agentOut, dst); } catch (e) { console.log(c.warn('SyncAgent.exe 拷贝失败：' + e.message)); }
    }
  }

  // SDK 来自 build/webview2 时，把三个 DLL 也补进 dist
  for (const dll of ['Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll']) {
    const from = path.join(sdk.dir, dll);
    const to = path.join(DIST, dll);
    if (fs.existsSync(from) && !fs.existsSync(to) && !DRY) {
      fs.copyFileSync(from, to);
      console.log(c.ok('补入 ' + dll));
    }
  }
}

/* ---------------- 4. 体检 ---------------- */
function cmdCheck() {
  console.log(c.head('体检'));
  let bad = 0;
  const fail = (msg) => { bad++; console.log(c.bad(msg)); };
  const pass = (msg) => console.log(c.ok(msg));
  const warn = (msg) => console.log(c.warn(msg));

  // 4.1 语法
  const jsFiles = [
    path.join(ROOT, 'server.js'),
    ...walk(path.join(ROOT, 'lib')).filter((f) => f.name.endsWith('.js')).map((f) => f.abs),
    ...walk(path.join(ROOT, 'public')).filter((f) => f.name.endsWith('.js')).map((f) => f.abs),
    ...walk(path.join(ROOT, 'tools')).filter((f) => f.name.endsWith('.js')).map((f) => f.abs),
  ];
  let syntaxOk = 0;
  for (const f of jsFiles) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0) syntaxOk++;
    else fail(`语法错误 ${path.relative(ROOT, f)}\n${(r.stderr || '').trim()}`);
  }
  if (syntaxOk === jsFiles.length) pass(`语法检查 ${syntaxOk}/${jsFiles.length} 个 js 通过`);

  // 4.2 源 / 包 一致性
  if (!fs.existsSync(DIST)) {
    fail('dist/FingerprintBrowser 不存在（先跑 sync）');
  } else {
    const pairs = [];
    for (const rel of SYNC_FILES) pairs.push([path.join(ROOT, rel), path.join(DIST, rel)]);
    for (const dir of SYNC_DIRS) {
      for (const f of walk(path.join(ROOT, dir))) {
        if (SYNC_EXT.has(path.extname(f.name).toLowerCase())) {
          pairs.push([f.abs, path.join(DIST, dir, f.name)]);
        }
      }
    }
    const drift = [];
    const missing = [];
    for (const [a, b] of pairs) {
      if (!fs.existsSync(b)) { missing.push(path.relative(DIST, b)); continue; }
      if (sha(a) !== sha(b)) drift.push(path.relative(DIST, b));
    }
    if (missing.length) fail(`包里缺 ${missing.length} 个文件：${missing.slice(0, 6).join(', ')}${missing.length > 6 ? ' …' : ''}`);
    else if (drift.length) fail(`${drift.length} 个文件与源码不一致（先跑 sync）：${drift.slice(0, 6).join(', ')}${drift.length > 6 ? ' …' : ''}`);
    else pass(`源码与包一致（${pairs.length} 个文件）`);

    // 4.3 运行时与内核
    const must = [
      ['runtime/node.exe', '随包 Node 运行时'],
      ['kernel/chrome.exe', '指纹内核'],
      ['kernel/BUILD_INFO.json', '内核构建信息'],
      ['kernel/LICENSE', '内核许可证（BSD-3 要求）'],
      ['FingerprintBrowser.exe', '启动器'],
      ['SyncAgent.exe', '同步代理'],
      ['Microsoft.Web.WebView2.Core.dll', 'WebView2 托管 DLL'],
      ['WebView2Loader.dll', 'WebView2 加载器'],
      ['使用说明.txt', '随包说明'],
    ];
    for (const [rel, label] of must) {
      if (fs.existsSync(path.join(DIST, rel))) pass(`${label}：${rel}`);
      else fail(`缺少 ${rel}（${label}）`);
    }

    // 4.4 内核信息与版本
    const infoPath = path.join(DIST, 'kernel', 'BUILD_INFO.json');
    if (fs.existsSync(infoPath)) {
      const info = readJson(infoPath);
      pass(`内核 ${info.version}，canvas 伪装 ${info.canvasSpoof ? '开' : '关'}`);
    }
    const guide = path.join(DIST, '使用说明.txt');
    if (fs.existsSync(guide)) {
      const t = fs.readFileSync(guide, 'utf8');
      const v = pkgVersion();
      if (t.includes(v)) pass(`使用说明.txt 版本号 ${v}`);
      else fail(`使用说明.txt 版本号不是 ${v}（跑一次 sync 重新渲染）`);
    }
    const apiPath = path.join(DIST, 'lib', 'api.js');
    if (fs.existsSync(apiPath)) {
      const m = fs.readFileSync(apiPath, 'utf8').match(/const VERSION = '([^']+)'/);
      if (m && m[1] === pkgVersion()) pass(`程序内版本号 ${m[1]}`);
      else fail(`程序内版本号 ${m ? m[1] : '?'} 与 package.json ${pkgVersion()} 不一致`);
    }

    // 官网页源码在仓库里（GitHub Pages 服务 docs/）。这里只查徽标比程序版本旧；
    // 更新日志是否补全由 publish-update.js 回读时把关（发版时才知道要写什么）。
    const sitePage = path.join(ROOT, 'docs', 'index.html');
    if (fs.existsSync(sitePage)) {
      const badge = /<span class="badge on">v(\d+\.\d+\.\d+)<\/span>/.exec(fs.readFileSync(sitePage, 'utf8'));
      if (!badge) fail('官网页 docs/index.html 里没找到版本徽标');
      else if (cmpVersion(badge[1], pkgVersion()) < 0) {
        warn(`官网页徽标还是 v${badge[1]}，程序已是 v${pkgVersion()}（发版时会同步）`);
      } else pass(`官网页徽标 v${badge[1]}`);
    } else warn('docs/index.html 不存在（官网页源码，发布时会用到）');

    // 4.5 打包时会被排除的东西（存在是正常的，只是提醒）
    const dataDir = path.join(DIST, 'data');
    if (fs.existsSync(dataDir)) {
      const n = walk(dataDir).length;
      warn(`dist/data 里有 ${n} 个文件（用户真实数据），打包时会排除`);
    }
    if (fs.existsSync(path.join(DIST, 'kernel-150-bak'))) {
      warn('dist/kernel-150-bak 是旧内核备份（432MB），打包时会排除，可手动删掉');
    }
  }

  // 4.6 服务是否在跑（改动需要重启才生效）
  const port = Number(process.env.PB_PORT || 50325);
  const listening = spawnSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true })
    .stdout.split(/\r?\n/).some((l) => l.includes('LISTENING') && l.includes(':' + port + ' '));
  if (listening) warn(`端口 ${port} 有服务在跑：同步后要重启软件窗口才生效`);
  else console.log(c.dim(`端口 ${port} 空闲`));

  console.log('');
  if (bad) {
    console.log(c.bad(`体检未通过（${bad} 项）`));
    process.exit(1);
  }
  console.log(c.ok('体检通过'));
}

/* ---------------- 5. 打包 ---------------- */
const ZIP_EXCLUDE = [
  /^data\//i,             // 用户真实数据：环境、Cookie、日志
  /^kernel-150-bak\//i,   // 旧内核备份
  /^.*\.zip$/i,           // 旧包
  /^server\.log$/i,
  /^\.DS_Store$/i,
  /\.old-\d+$/i,   // 软件内更新时被改名占位的旧文件
];

async function cmdZip() {
  const version = pkgVersion();
  const out = path.join(DIST_PARENT, `${PRODUCT}-v${version}-绿色版.zip`);
  console.log(c.head(`打包 v${version}`));
  if (!fs.existsSync(DIST)) throw new Error('dist/FingerprintBrowser 不存在（先跑 sync）');

  const all = walk(DIST);
  // zip 内统一带顶层目录 FingerprintBrowser/，解压出来是一个完整文件夹，不会散一地
  const files = all
    .filter((f) => !ZIP_EXCLUDE.some((re) => re.test(f.name)))
    .map((f) => ({ name: path.basename(DIST) + '/' + f.name, abs: f.abs }));
  const skipped = all.length - files.length;
  const totalBytes = files.reduce((s, f) => s + fs.statSync(f.abs).size, 0);
  console.log(c.dim(`  收 ${files.length} 个文件（${mb(totalBytes)}），排除 ${skipped} 个（data/、旧内核备份、旧包）`));
  console.log(c.dim(`  → ${path.relative(ROOT, out)}`));

  if (DRY) { console.log(c.dim('  [dry] 不写文件')); return; }

  if (fs.existsSync(out) && !FORCE) {
    console.log(c.warn('同名 zip 已存在，将被覆盖（--force 可跳过此提示）'));
    fs.unlinkSync(out);
  }

  const t0 = Date.now();
  let lastTick = 0;
  const level = Math.max(0, Math.min(9, Number(optVal('level', 6))));

  const result = await createZip(out, files, {
    level,
    onProgress: (p) => {
      const now = Date.now();
      if (now - lastTick < 800) return;
      lastTick = now;
      const pct = p.totalBytes ? Math.round((p.doneBytes / p.totalBytes) * 100) : 0;
      process.stdout.write(`\r  ${p.doneFiles}/${p.totalFiles} 个文件，${pct}%   `);
    },
  });

  process.stdout.write('\r' + ' '.repeat(48) + '\r');
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const size = fs.statSync(out).size;
  console.log(c.ok(`${result.files} 个文件 → ${mb(size)}（压缩率 ${(size / totalBytes * 100).toFixed(0)}%），用时 ${secs}s`));

  // 包内容体检：排除规则有没有真的生效
  const list = spawnSync('tar.exe', ['-tf', out], { encoding: 'utf8', windowsHide: true });
  if (list.status === 0) {
    const names = list.stdout.split(/\r?\n/).filter(Boolean);
    const leaked = names.filter((n) => /\/data\//.test(n) || /kernel-150-bak/.test(n));
    if (leaked.length) console.log(c.bad(`包里混进了 ${leaked.length} 个不该有的文件，例如 ${leaked[0]}`));
    else console.log(c.ok(`包内 ${names.length} 个条目，无 data/ 与旧内核备份`));
  }
}

/**
 * 增量包：只装程序文件（lib/ public/ 几个 exe/dll），不含 kernel/ 和 runtime/。
 * 内核和运行时几乎不变，每次发版真正改的就是这一两 MB，
 * 客户端下这个就够，不用为了改几行代码重下 220MB。
 */
const PROGRAM_FILES = [
  'server.js', 'package.json', 'README.md', 'THIRD_PARTY_NOTICES.md', '使用说明.txt',
  'FingerprintBrowser.exe', 'SyncAgent.exe',
  'Microsoft.Web.WebView2.Core.dll', 'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll',
];
const PROGRAM_DIRS = ['lib/', 'public/'];

function isProgramFile(name) {
  if (PROGRAM_FILES.includes(name)) return true;
  return PROGRAM_DIRS.some((d) => name.startsWith(d));
}

async function cmdPatch() {
  const version = pkgVersion();
  const out = path.join(DIST_PARENT, `${PRODUCT}-v${version}-增量包.zip`);
  console.log(c.head(`打增量包 v${version}`));
  if (!fs.existsSync(DIST)) throw new Error('dist/FingerprintBrowser 不存在（先跑 sync）');

  const all = walk(DIST);
  const files = all
    .filter((f) => !ZIP_EXCLUDE.some((re) => re.test(f.name)))
    .filter((f) => isProgramFile(f.name))
    .map((f) => ({ name: path.basename(DIST) + '/' + f.name, abs: f.abs }));

  const totalBytes = files.reduce((s, f) => s + fs.statSync(f.abs).size, 0);
  console.log(c.dim(`  收 ${files.length} 个程序文件（${mb(totalBytes)}），不含内核与运行时`));
  console.log(c.dim(`  → ${path.relative(ROOT, out)}`));
  if (DRY) { console.log(c.dim('  [dry] 不写文件')); return; }

  if (fs.existsSync(out)) { try { fs.unlinkSync(out); } catch {} }
  const level = Math.max(0, Math.min(9, Number(optVal('level', 9))));
  const t0 = Date.now();
  const result = await createZip(out, files, { level });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  const size = fs.statSync(out).size;
  console.log(c.ok(`${result.files} 个文件 → ${mb(size)}，用时 ${secs}s`));
  console.log(c.dim(`  完整包约 222MB，增量包只有它的 ${(size / 233000000 * 100).toFixed(1)}%`));
}

/* ---------------- 入口 ---------------- */
async function main() {
  switch (cmd) {
    case 'version': return cmdVersion();
    case 'sync': return cmdSync();
    case 'exe': return cmdExe();
    case 'check': return cmdCheck();
    case 'zip': return cmdZip();
    case 'patch': return cmdPatch();
    case 'all': {
      cmdSync();
      cmdExe();
      cmdCheck();
      if (!flag('no-zip')) { await cmdZip(); await cmdPatch(); }
      return;
    }
    default:
      console.log(`${PRODUCT} · 构建脚本

  node tools/build.js version <x.y.z>   升版本（package.json / lib/api.js / README）
  node tools/build.js sync              同步源码到 dist/FingerprintBrowser
  node tools/build.js exe               编译 FingerprintBrowser.exe + SyncAgent.exe
  node tools/build.js check             语法 / 一致性 / 包内容体检
  node tools/build.js zip               打包 dist/影匣-v<版本>-绿色版.zip（全量，约 222MB）
  node tools/build.js patch             打包 dist/影匣-v<版本>-增量包.zip（只有程序文件，约 1MB）
  node tools/build.js all               sync → exe → check → zip → patch

选项：--dry-run  --no-zip  --force  --level N`);
  }
}

main().catch((err) => {
  console.error('\n' + c.bad(err.message));
  if (flag('verbose')) console.error(err.stack);
  process.exit(1);
});

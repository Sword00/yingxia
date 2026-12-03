'use strict';
/**
 * 发布新版本（一条命令）
 *
 *   node tools/publish-update.js --version 0.9.26 --notes "这次改了什么"
 *   node tools/publish-update.js --no-build                 # 复用现有 dist 里的 zip
 *   node tools/publish-update.js --only=github|mirror       # 只发其中一半
 *   node tools/publish-update.js --dry-run
 *
 * 流程：
 *   1. 升版本 → sync → check → 打包
 *   2. 传 GitHub Release（唯一的安装包存放点，官方源 + gh-proxy / ghfast 两个加速镜像）
 *   3. HTTPS PUT 把 latest.json 和官网页推到镜像站（几十 KB，秒级）
 *   4. 回读确认清单和三个下载地址
 *
 * 为什么小文件走 HTTPS 不走 scp：
 *   这台机器到服务器的 SSH 会话会被反复重置（服务器 auth.log 里
 *   kex_exchange_identification: read: Connection reset by peer），传 200 字节的清单能挂十几分钟；
 *   同一时刻 HTTPS 稳定在 0.5 秒。
 *   上传端点：PUT https://yx.zyxinxi.com/fp/deploy/<name> 或 /site/<name>，
 *   由服务器上的 yingxia-deploy.service（deploy/deploy-server.py）落盘，需要 X-Deploy-Token。
 *
 * 令牌：环境变量 PB_DEPLOY_TOKEN，或 data/deploy.token（一行）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
const val = (n, d) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const DOMAIN = val('domain', 'yx.zyxinxi.com');
const REPO = val('repo', 'Sword00/yingxia');
const NOTES = val('notes', '');
const NEXT = val('version', '');
const ONLY = String(val('only', '')).trim(); // '' | github | mirror
const DRY = flag('dry-run');
const SKIP_BUILD = flag('skip-build');
const NO_BUILD = flag('no-build');

/** 发布令牌：环境变量优先，其次 data/deploy.token（一行） */
function deployToken() {
  const env = String(process.env.PB_DEPLOY_TOKEN || '').trim();
  if (env) return env;
  const f = path.join(ROOT, 'data', 'deploy.token');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  throw new Error('找不到发布令牌：设置环境变量 PB_DEPLOY_TOKEN，或把令牌写到 data/deploy.token');
}
const DEPLOY_TOKEN = (() => {
  try { return deployToken(); } catch { return ''; }
})();

const t0 = Date.now();
const step = (msg) => console.log(`\n▸ ${msg}`);
const okMsg = (msg) => console.log(`  ✓ ${msg}`);
const warn = (msg) => console.log(`  ! ${msg}`);
const took = () => `（${((Date.now() - t0) / 1000).toFixed(1)}s）`;

/* ---------------- 基础工具 ---------------- */

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8', windowsHide: true, ...opts, timeout: opts.timeout ?? 30 * 60 * 1000,
  });
  if (r.error) {
    // spawnSync 被 timeout 杀掉时 error.code === 'ETIMEDOUT'
    const timedOut = r.error.code === 'ETIMEDOUT' || /timed?\s*out/i.test(r.error.message || '');
    const e = new Error(cmd + (timedOut ? ' 超时' : ' 执行失败') + '：' + r.error.message);
    e.timedOut = timedOut;
    e.code = r.error.code;
    throw e;
  }
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || '').trim();
    const e = new Error(`${cmd} 失败：${msg.slice(0, 400)}`);
    e.exitCode = r.status;
    // 这些是「链路抽风」，值得重试；参数错、文件不存在之类不该重试
    e.transient = /Connection (reset|closed|refused|timed out)|Broken pipe|kex_exchange|ssh_exchange|Timeout|timed out|No route to host|Operation timed out|packet_write_wait|ECONNRESET/i
      .test(msg);
    throw e;
  }
  return (r.stdout || '').trim();
}

function shQuiet(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 30 * 60 * 1000, ...opts });
  return r;
}

function gh(args) {
  return sh('gh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
}

const mb = (b) => (b / 1048576).toFixed(1) + ' MB';

/* ---------------- 1. 构建 ---------------- */

function build() {
  const node = process.execPath;
  if (NEXT) {
    step(`升版本 → ${NEXT}${took()}`);
    sh(node, [path.join(ROOT, 'tools', 'build.js'), 'version', NEXT], { cwd: ROOT });
    okMsg('package.json / lib/api.js / README 版本号已同步');
  }
  if (SKIP_BUILD) {
    step('跳过构建（--skip-build），复用现有 zip');
    return;
  }
  step('同步 + 体检 + 打包');
  sh(node, [path.join(ROOT, 'tools', 'build.js'), 'sync'], { cwd: ROOT });
  sh(node, [path.join(ROOT, 'tools', 'build.js'), 'check'], { cwd: ROOT });
  sh(node, [path.join(ROOT, 'tools', 'build.js'), 'zip'], { cwd: ROOT });
  sh(node, [path.join(ROOT, 'tools', 'build.js'), 'patch'], { cwd: ROOT });
  okMsg('打包完成（全量 + 增量）' + took());
}

/* ---------------- 2. 本地校验 ---------------- */

function readPkg() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
}

function hashZip(zip) {
  // 233 MB 一次性读进内存没必要，分块算
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(zip, 'r');
  const buf = Buffer.allocUnsafe(4 * 1024 * 1024);
  try {
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

/* ---------------- 3. GitHub Release（快链路） ---------------- */

function githubAssetUrl(version) {
  return `https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}.zip`;
}

/** 远端资产的 sha256（GitHub 以 sha256:<hex> 形式给出）；没有则返回空串 */
function assetDigest(version, asset) {
  const r = shQuiet('gh', ['api', `repos/${REPO}/releases/tags/v${version}`,
    '--jq', `.assets[] | select(.name=="${asset}") | .digest`]);
  return (r.stdout || '').trim().replace(/^sha256:/, '');
}

function publishGithub(version, zip, notes, sha256) {
  step('发布到 GitHub Release（本机上行快链路）');
  // 已存在就不重复建（可重试）
  const view = shQuiet('gh', ['release', 'view', `v${version}`, '--repo', REPO,
    '--json', 'assets', '--jq', '.assets[].name']);
  if (view.status !== 0) {
    gh(['release', 'create', `v${version}`, '--repo', REPO,
      '--title', `影匣 v${version}`,
      '--notes', notes || `v${version}`]);
    okMsg(`已创建 Release v${version}`);
  } else {
    okMsg(`Release v${version} 已存在，复用`);
  }
  const names = (view.stdout || '').split(/\r?\n/).filter(Boolean);
  const asset = `yingxia-v${version}.zip`;
  if (names.includes(asset)) {
    // 同版本重发时包可能已被重新打包，旧资产留着会让 sha256 对不上，
    // 客户端校验失败后直接拒装 —— 必须比对真实摘要，不一致就换掉。
    const remote = assetDigest(version, asset);
    if (remote === sha256) {
      okMsg(`资产 ${asset} 已在且 sha256 一致，跳过上传`);
      return githubAssetUrl(version);
    }
    warn(`资产 ${asset} 的 sha256 与本次打包不一致（远端 ${remote ? remote.slice(0, 16) : '未知'}… 本地 ${sha256.slice(0, 16)}…），换掉重传`);
    gh(['release', 'delete-asset', `v${version}`, asset, '--repo', REPO, '--yes']);
    okMsg('旧资产已删除');
  }
  const stage = path.join(os.tmpdir(), `gh-rel-${version}`);
  fs.mkdirSync(stage, { recursive: true });
  const dst = path.join(stage, asset);
  if (!fs.existsSync(dst) || fs.statSync(dst).size !== fs.statSync(zip).size) fs.copyFileSync(zip, dst);
  const t = Date.now();
  gh(['release', 'upload', `v${version}`, dst, '--repo', REPO]);
  okMsg(`已上传资产 ${asset}（${((Date.now() - t) / 1000).toFixed(1)}s）`);
  try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
  return githubAssetUrl(version);
}

/* ---------------- 5. 清单与页面 ---------------- */

function writeManifest(version, size, sha256, notes, patch) {
  // 安装包只放 GitHub Release（两个加速镜像 + 官方源）；
  // 镜像站上行只有 300 KB/s，不再托管安装包，只放清单/页面/cdn.js 这些小文件。
  const manifest = {
    version,
    url: `https://gh-proxy.com/https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}.zip`,
    urls: [
      `https://ghfast.top/https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}.zip`,
      `https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}.zip`,
    ],
    size,
    sha256,
    date: new Date().toISOString().slice(0, 10),
    notes: notes || `v${version}`,
  };
  // 增量包：只有程序文件（约 0.4MB），内核没变时客户端优先下它
  if (patch && patch.size) {
    manifest.patch_url = `https://gh-proxy.com/https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}-patch.zip`;
    manifest.patch_urls = [
      `https://ghfast.top/https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}-patch.zip`,
      `https://github.com/${REPO}/releases/download/v${version}/yingxia-v${version}-patch.zip`,
    ];
    manifest.patch_size = patch.size;
    manifest.patch_sha256 = patch.sha256;
  }
  const local = path.join(os.tmpdir(), `latest-${version}.json`);
  fs.writeFileSync(local, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return local;
}

/**
 * 用 HTTPS PUT 传一个小文件到镜像站（几百字节到几十 KB）。
 * 为什么不走 scp：这条线路上的 SSH 会话会被反复重置（auth.log 里 kex_exchange_identification: Connection reset），
 * 传 200 字节的清单能挂十几分钟；而 HTTPS 一直稳在 0.5 秒。
 * 端点（由服务器上的 yingxia-deploy.service 处理）：
 *   kind='fp'    → PUT /fp/deploy/<name>  → 落盘到 fp/<name>
 *   kind='site'  → PUT /site/<name>       → 落盘到站点根目录 <name>（官网页、cdn.js）
 */
async function putFile(local, name, kind = 'fp') {
  const body = fs.readFileSync(local);
  const base = kind === 'site' ? `/site/` : `/fp/deploy/`;
  const r = await fetch(`https://${DOMAIN}${base}${encodeURIComponent(name)}`, {
    method: 'PUT',
    headers: { 'X-Deploy-Token': DEPLOY_TOKEN, 'Content-Type': 'application/octet-stream' },
    body,
    signal: AbortSignal.timeout(60 * 1000),
  });
  if (r.status !== 201 && r.status !== 204) {
    const text = await r.text().catch(() => '');
    throw new Error(`上传 ${name} 失败：HTTP ${r.status} ${text.slice(0, 120)}`);
  }
  // 回读确认内容一致
  const back = await fetch(`https://${DOMAIN}${base}${encodeURIComponent(name)}`, {
    cache: 'no-store', signal: AbortSignal.timeout(30 * 1000),
  });
  if (!back.ok) throw new Error(`回读 ${name} 失败：HTTP ${back.status}`);
  const got = Buffer.from(await back.arrayBuffer());
  if (!got.equals(body)) throw new Error(`回读 ${name} 内容不一致（${got.length} != ${body.length} 字节）`);
  return got.length;
}

function pushManifest(local, version) {
  step('更新版本清单（HTTPS 上传，几 KB）');
  return (async () => {
    const tA = Date.now();
    const n = await putFile(local, 'latest.json');
    okMsg(`镜像站 latest.json 已更新（${n} 字节，${((Date.now() - tA) / 1000).toFixed(1)}s）`);

    // GitHub 仓库里的 latest.json（客户端回退源）
    try {
      const b64 = fs.readFileSync(local).toString('base64');
      const sha = shQuiet('gh', ['api', `repos/${REPO}/contents/latest.json`, '--jq', '.sha']).stdout.trim();
      if (!sha) { warn('仓库里没有 latest.json，跳过'); return; }
      const body = JSON.stringify({
        message: `清单：v${version}`, content: b64, sha, branch: 'main',
      });
      const bf = path.join(os.tmpdir(), `pb_latest_${version}.json`);
      fs.writeFileSync(bf, body, 'utf8');
      gh(['api', '--method', 'PUT', `repos/${REPO}/contents/latest.json`, '--input', bf, '--jq', '.commit.html_url']);
      fs.unlinkSync(bf);
      okMsg('GitHub 仓库 latest.json 已更新');
    } catch (e) {
      warn('GitHub latest.json 更新失败（不影响主链路）：' + e.message.slice(0, 100));
    }
  })();
}

/** 版本号按数字比较（0.9.9 < 0.9.25，不能按字典序） */
function cmpVer(a, b) {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * 把一版写进官网页的更新日志表格：同版本就地更新，新版本按号插入，整体重排。
 * 幂等——重跑同一版不会产生重复行。
 */
function upsertLogRow(text, version, notes, date) {
  const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(text);
  if (!body) return null;
  // 旧脚本留下的嵌套 <td class="v"><td class="v">v0.9.24</td></td>，先拉平
  const inner = body[1].replace(/<td class="v"><td class="v">(v\d+\.\d+\.\d+)<\/td><\/td>/g, '<td class="v">$1</td>');
  const RE = /<tr><td class="v">v(\d+\.\d+\.\d+)<\/td><td>([^<]*)<\/td><td>([\s\S]*?)<\/td><\/tr>/g;
  const rows = [];
  let m;
  while ((m = RE.exec(inner))) rows.push({ v: m[1], date: m[2], note: m[3].trim() });

  const hit = rows.find((r) => r.v === version);
  // 重发同一版又没给说明时，保留原来那行，别把写好的更新日志冲掉
  const note = String(notes || '').replace(/</g, '&lt;').trim() || (hit ? hit.note : `v${version}`);
  if (hit) { hit.date = date; hit.note = note; } else rows.push({ v: version, date, note });

  rows.sort((a, b) => cmpVer(b.v, a.v));
  const out = '\n' + rows
    .map((r) => `        <tr><td class="v">v${r.v}</td><td>${r.date}</td><td>${r.note}</td></tr>`)
    .join('\n') + '\n      ';
  return text.replace(/<tbody>[\s\S]*?<\/tbody>/, `<tbody>${out}</tbody>`);
}

/** 把版本号、下载链接、大小、SHA、更新日志写进官网页，返回新文本（不落盘、不上传） */
function renderSite(text, version, size, sha256, notes) {
  let out = text;
  // 只改「当前版本」那几处：徽标 + 三个下载链接。
  // 不能用全局替换，否则会把更新日志里同号的历史行也一起改掉。
  out = out.replace(/(<span class="badge on">v)\d+\.\d+\.\d+(<\/span>)/, `$1${version}$2`);
  out = out.replace(/\/download\/v\d+\.\d+\.\d+\/yingxia-v\d+\.\d+\.\d+\.zip/g,
    `/download/v${version}/yingxia-v${version}.zip`);
  out = out.replace(/(· )\d+(?:\.\d+)? MB(<\/div>)/g, `$1${mb(size)}$2`);
  out = out.replace(/(SHA-256\u3000)[a-f0-9]{64}/, `$1${sha256}`);
  return upsertLogRow(out, version, notes, new Date().toISOString().slice(0, 10)) || out;
}

function patchSite(version, size, sha256, notes) {
  if (!fs.existsSync(SITE_PAGE)) {
    warn(`没找到官网页源文件：${SITE_PAGE}（跳过，安装包和清单不受影响）`);
    return Promise.resolve();
  }
  return (async () => {
    step('同步官网页（版本号 / 下载链接 / 大小 / SHA / 更新日志）');
    const text = fs.readFileSync(SITE_PAGE, 'utf8');
    if (!/<span class="badge on">v\d+\.\d+\.\d+<\/span>/.test(text)) {
      warn('官网页里没找到版本徽标，跳过');
      return;
    }

    const out = renderSite(text, version, size, sha256, notes);
    if (!/<tbody>[\s\S]*?<\/tbody>/.test(out)) warn('官网页里没找到更新日志表格，只更新了版本号和下载链接');

    // 先写回仓库里的源文件（GitHub Pages 就服务 docs/），再上传到镜像站
    fs.writeFileSync(SITE_PAGE, out, 'utf8');
    const n = await putFile(SITE_PAGE, 'index.html', 'site');
    okMsg(`官网页已升到 v${version}（${n} 字节）`);
    okMsg(`仓库源文件已更新：${path.relative(ROOT, SITE_PAGE)}（记得 git commit）`);
  })();
}

/* ---------------- 6. 回读确认 ---------------- */

async function verifyLive(version, sha256) {
  step('回读确认');
  const m = await (await fetch(`https://${DOMAIN}/fp/latest.json`, { cache: 'no-store' })).json();
  if (m.version !== version) throw new Error('清单回读不一致：' + JSON.stringify(m).slice(0, 120));
  if (sha256 && m.sha256 !== sha256) {
    throw new Error(`清单里的 sha256 和本地包不符：远端 ${String(m.sha256).slice(0, 16)}… 本地 ${sha256.slice(0, 16)}…`);
  }
  okMsg(`清单 version=${m.version} sha256=${String(m.sha256).slice(0, 16)}…`);

  for (const u of [m.url, ...(m.urls || [])]) {
    const r = await fetch(u, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error('下载地址不可用：' + u + ' → ' + r.status);
  }
  okMsg(`${1 + (m.urls || []).length} 个下载地址全部 200`);

  // 官网页也要回读：以前只验清单，页面停在上个版本也不会有人发现
  const page = await (await fetch(`https://${DOMAIN}/index.html`, { cache: 'no-store' })).text();
  const badge = /<span class="badge on">v(\d+\.\d+\.\d+)<\/span>/.exec(page);
  if (!badge) throw new Error('官网页回读没找到版本徽标');
  if (badge[1] !== version) throw new Error(`官网页徽标还是 v${badge[1]}，应为 v${version}`);
  const pageSha = /SHA-256\u3000([a-f0-9]{64})/.exec(page);
  if (sha256 && (!pageSha || pageSha[1] !== sha256)) throw new Error('官网页上的 SHA-256 和本地包不符');
  if (!page.includes(`<td class="v">v${version}</td>`)) {
    throw new Error(`官网页更新日志里没有 v${version} 这一行`);
  }
  okMsg(`官网页徽标 v${badge[1]}、SHA、更新日志均已同步`);
}

/* ---------------- 入口 ---------------- */

// 官网页源文件在仓库里（GitHub Pages 直接服务 main 分支的 docs/），
// 不再从 %TEMP% 这类一旦清掉就没的地方读。要用别的副本：--site=<路径>
const SITE_PAGE = val('site', path.join(ROOT, 'docs', 'index.html'));

(async () => {
  if (!ONLY || ONLY === 'github' || ONLY === 'mirror') {
    // 正常
  } else {
    throw new Error('--only 只能是 github 或 mirror');
  }

  if (!NO_BUILD) build();

  const pkg = readPkg();
  const version = pkg.version;
  const product = pkg.displayName || '影匣';
  const zip = path.join(ROOT, 'dist', `${product}-v${version}-绿色版.zip`);
  if (!fs.existsSync(zip)) throw new Error('没找到打包结果：' + zip);

  const size = fs.statSync(zip).size;
  const sha256 = hashZip(zip);
  step(`包：${path.basename(zip)}  ${mb(size)}  sha256=${sha256.slice(0, 16)}…${took()}`);

  // 增量包（只有程序文件，约 0.4MB）：客户端优先下它
  const patchZip = path.join(ROOT, 'dist', `${product}-v${version}-增量包.zip`);
  let patch = null;
  if (fs.existsSync(patchZip)) {
    const pSize = fs.statSync(patchZip).size;
    patch = { path: patchZip, size: pSize, sha256: hashZip(patchZip) };
    console.log(`  增量包 ${path.basename(patchZip)}  ${mb(pSize)}  sha256=${patch.sha256.slice(0, 16)}…`);
  } else {
    warn('没有增量包（先跑 build.js patch）；客户端这次会下全量包');
  }

  if (DRY) {
    console.log('\n[dry-run] 会执行：');
    console.log('  1) gh release create/upload v' + version + '（安装包，约 45s；已存在则比对 sha256，不一致换掉重传）');
    console.log(`  2) HTTPS PUT latest.json → https://${DOMAIN}/fp/latest.json`);
    console.log(`  3) HTTPS PUT 官网页 → https://${DOMAIN}/index.html（源文件 ${path.relative(ROOT, SITE_PAGE)}）`);
    console.log(`  4) 回读清单、下载地址、官网页版本号与 SHA`);
    console.log('  说明：安装包只放 GitHub；镜像站只托管清单和官网页这些小文件');
    // 顺带把官网页渲染一遍，能提前发现徽标 / 表格没匹配上这类问题
    if (fs.existsSync(SITE_PAGE)) {
      const before = fs.readFileSync(SITE_PAGE, 'utf8');
      const after = renderSite(before, version, size, sha256, NOTES);
      const bBadge = /<span class="badge on">v(\d+\.\d+\.\d+)<\/span>/.exec(before);
      const aBadge = /<span class="badge on">v(\d+\.\d+\.\d+)<\/span>/.exec(after);
      console.log(`\n[dry-run] 官网页：v${bBadge ? bBadge[1] : '?'} → v${aBadge ? aBadge[1] : '?'}` +
        `，更新日志 ${(before.match(/<td class="v">v/g) || []).length} → ${(after.match(/<td class="v">v/g) || []).length} 行` +
        `，体积 ${before.length} → ${after.length}`);
      const preview = path.join(os.tmpdir(), `site-preview-${version}.html`);
      fs.writeFileSync(preview, after, 'utf8');
      console.log(`[dry-run] 预览（未上传）：${preview}`);
    }
    return;
  }

  // 安装包只发 GitHub
  if (!ONLY || ONLY === 'github') {
    publishGithub(version, zip, NOTES, sha256);
    if (patch) {
      // 增量包在 Release 里的名字固定带 -patch，清单里的 patch_url 指向它
      const stage = path.join(os.tmpdir(), `gh-patch-${version}`);
      fs.mkdirSync(stage, { recursive: true });
      const dst = path.join(stage, `yingxia-v${version}-patch.zip`);
      fs.copyFileSync(patch.path, dst);
      try {
        gh(['release', 'upload', `v${version}`, dst, '--repo', REPO, '--clobber']);
        okMsg(`已上传增量包（${mb(patch.size)}）`);
      } catch (e) {
        warn('增量包上传失败（客户端会自动退回全量包）：' + e.message.slice(0, 100));
        patch = null;
      }
      try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}
    }
  }

  // 镜像站只放清单和页面（两个都是 async：必须 await，否则失败会被上面的 catch 漏掉）
  if (!ONLY || ONLY === 'mirror') {
    await pushManifest(writeManifest(version, size, sha256, NOTES, patch), version);
    await patchSite(version, size, sha256, NOTES);
  }
  await verifyLive(version, sha256);

  console.log(`\n✓ 已发布 v${version}，全程 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  console.log(`  https://${DOMAIN}/fp/latest.json`);
  console.log('  下次发版：node tools/publish-update.js --version 0.9.26 --notes "改了什么"');
})().catch((e) => {
  console.error('\n✗ ' + e.message);
  if (e.timedOut || e.transient) {
    console.error('  （链路问题，重跑同一条命令即可：已完成的步骤会自动跳过 / 复用）');
  }
  process.exitCode = 1;
});

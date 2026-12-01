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
  okMsg('打包完成' + took());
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

function publishGithub(version, zip, notes) {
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
    warn(`资产 ${asset} 已在，跳过上传（要重传先 gh release delete-asset）`);
    return githubAssetUrl(version);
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

function writeManifest(version, size, sha256, notes) {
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

function patchSite(version, size, sha256, notes) {
  if (!fs.existsSync(SITE_PAGE)) return Promise.resolve();
  return (async () => {
    step('同步官网页（版本号 / 下载链接 / SHA / 更新日志）');
    const text = fs.readFileSync(SITE_PAGE, 'utf8');
    const shaOld = /SHA-256\u3000([a-f0-9]{64})/.exec(text);
    const verOld = /<span class="badge on">v(\d+\.\d+\.\d+)<\/span>/.exec(text);
    if (!verOld) { warn('官网页里没找到版本徽标，跳过'); return; }

    let out = text;
    const oldVer = verOld[1];
    out = out.replace(`<td class="v">v${oldVer}</td>`, '<td class="v">@@KEEP@@</td>');
    out = out.split(`v${oldVer}`).join(`v${version}`);
    out = out.split(`fp-${oldVer}.zip`).join(`fp-${version}.zip`);
    if (shaOld) out = out.replace(shaOld[1], sha256);
    out = out.replace('@@KEEP@@', `<td class="v">v${oldVer}</td>`);

    const row = `<tr><td class="v">v${version}</td><td>${new Date().toISOString().slice(0, 10)}</td><td>${
      String(notes || `v${version}`).replace(/</g, '&lt;')}</td></tr>`;
    out = out.replace(`<tr><td class="v">v${oldVer}</td>`, `${row}\n      <tr><td class="v">v${oldVer}</td>`);

    const stage = path.join(os.tmpdir(), `site-${version}.html`);
    fs.writeFileSync(stage, out, 'utf8');
    const n = await putFile(stage, 'index.html', 'site');
    okMsg(`官网页已升到 v${version}（${n} 字节）`);
    try { fs.unlinkSync(stage); } catch {}
  })();
}

/* ---------------- 6. 回读确认 ---------------- */

async function verifyLive(version) {
  step('回读确认');
  const m = await (await fetch(`https://${DOMAIN}/fp/latest.json`, { cache: 'no-store' })).json();
  if (m.version !== version) throw new Error('清单回读不一致：' + JSON.stringify(m).slice(0, 120));
  okMsg(`清单 version=${m.version}`);

  for (const u of [m.url, ...(m.urls || [])]) {
    const r = await fetch(u, { method: 'HEAD', redirect: 'follow' });
    if (!r.ok) throw new Error('下载地址不可用：' + u + ' → ' + r.status);
  }
  okMsg(`${1 + (m.urls || []).length} 个下载地址全部 200`);
}

/* ---------------- 入口 ---------------- */

const SITE_PAGE = path.join(os.tmpdir(), 'yingxia-site', 'index.html');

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

  if (DRY) {
    console.log('\n[dry-run] 会执行：');
    console.log('  1) gh release create/upload v' + version + '（安装包，约 45s）');
    console.log(`  2) HTTPS PUT latest.json → https://${DOMAIN}/fp/latest.json`);
    console.log(`  3) HTTPS PUT 官网页 → https://${DOMAIN}/index.html`);
    console.log(`  4) 回读 https://${DOMAIN}/fp/latest.json`);
    console.log('  说明：安装包只放 GitHub；镜像站只托管清单和官网页这些小文件');
    return;
  }

  // 安装包只发 GitHub
  if (!ONLY || ONLY === 'github') publishGithub(version, zip, NOTES);

  // 镜像站只放清单和页面（两个都是 async：必须 await，否则失败会被上面的 catch 漏掉）
  if (!ONLY || ONLY === 'mirror') {
    await pushManifest(writeManifest(version, size, sha256, NOTES), version);
    await patchSite(version, size, sha256, NOTES);
  }
  await verifyLive(version);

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

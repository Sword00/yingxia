'use strict';
/**
 * 环境启动器
 * 负责：独立目录、代理转发、调试端口、指纹注入、进程生命周期
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const { PROFILES_DIR, FP_DIR, envs, proxies, audit, settings, apps } = require('./db');
const { startForwarder, checkProxy, httpViaProxy } = require('./proxy');
const { CDP, evaluate } = require('./cdp');
const fp = require('./fp');
const extensions = require('./extensions');

/** 运行中的会话：envId -> session */
const running = new Map();

const CANDIDATES = {
  edge: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  chrome: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe') : '',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ],
  // 随产品分发的开源内核（fingerprint-chromium），放在 <项目>/kernel/ 下
  fpchromium: [
    path.join(__dirname, '..', 'kernel', 'chrome-win', 'chrome.exe'),
    path.join(__dirname, '..', 'kernel', 'chrome.exe'),
    path.join(__dirname, '..', 'kernel', 'chrome-linux', 'chrome'),
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ],
};

/** 这套环境用的是不是「内核级指纹」内核（fingerprint-chromium） */
function isFpKernel(env) {
  if (env.browser_kind === 'fpchromium') return true;
  return settings.get('kernel.flavor', '') === 'fpchromium';
}

/**
 * 随包内核能不能安全启用 canvas 伪装。
 *
 * 150.0.7871.186 那版开 canvas 伪装后，页面读回像素（getImageData /
 * toDataURL / WebGL readPixels）会让渲染进程崩溃（上游 issue #94 / #104，
 * 根因是 PR #109 指出的宏参数未加括号导致越界读）；148 没有这个问题。
 * 这里以随包 kernel/BUILD_INFO.json 的 canvasSpoof 标记为准，
 * 没有标记或用了外部内核路径时一律按"不安全"处理，保持旧行为。
 */
function kernelCanvasSafe(exe) {
  try {
    const kernelDir = path.resolve(__dirname, '..', 'kernel');
    const resolved = path.resolve(exe);
    if (process.platform === 'win32'
      ? !resolved.toLowerCase().startsWith(kernelDir.toLowerCase())
      : !resolved.startsWith(kernelDir)) return false;
    const info = JSON.parse(fs.readFileSync(path.join(kernelDir, 'BUILD_INFO.json'), 'utf8'));
    return Boolean(info && info.canvasSpoof === true);
  } catch {
    return false;
  }
}

function detectBrowsers() {
  const out = [];
  for (const [kind, list] of Object.entries(CANDIDATES)) {
    for (const p of list) {
      if (p && fs.existsSync(p)) {
        out.push({ kind, label: kind === 'edge' ? 'Microsoft Edge' : 'Google Chrome', path: p });
        break;
      }
    }
  }
  return out;
}

function resolveExe(env) {
  if (env.exe_path && fs.existsSync(env.exe_path)) return env.exe_path;
  // 全局默认内核（设置页可改，比如换成 VirtualBrowser）
  const globalExe = settings.get('browser.exe', '');
  if (globalExe && fs.existsSync(globalExe)) return globalExe;

  // 兜底：只要产品自带的内核在，就绝不悄悄退回系统 Edge/Chrome
  // （以前新建环境默认 edge，用户会莫名其妙看到 Edge 界面）
  for (const p of CANDIDATES.fpchromium) {
    if (p && fs.existsSync(p)) return p;
  }

  for (const p of CANDIDATES[env.browser_kind] || []) {
    if (p && fs.existsSync(p)) return p;
  }
  const any = detectBrowsers()[0];
  if (any) return any.path;
  throw new Error('找不到浏览器内核，请在「设置」里指定可执行文件路径（推荐 VirtualBrowser 或 Chromium）');
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 找出正在使用某个 profile 目录的浏览器进程（含 fp 内核、Edge、Chrome）
 * 用于清理「服务重启后遗留的孤儿浏览器」——它们占着目录，导致再次启动拿不到调试端口
 */
function pidsUsingDir(dir) {
  try {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe' or Name='VirtualBrowser.exe'\" | " +
      "Where-Object { $_.CommandLine -like '*" + dir + "*' } | ForEach-Object { $_.ProcessId }";
    const out = require('child_process').execFileSync(
      'powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    return out.split(/\r?\n/).map((s) => Number(s.trim())).filter(Boolean);
  } catch {
    return [];
  }
}

/** 一次拿全部浏览器进程（pid + 命令行），用于「这个窗口属于哪个环境」的匹配 */
function chromeProcs() {
  try {
    const script = "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe' or Name='VirtualBrowser.exe'\" | " +
      "ForEach-Object { $_.ProcessId.ToString() + '|' + $_.CommandLine }";
    const out = require('child_process').execFileSync(
      'powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 15000 }
    );
    return out.split(/\r?\n/).map((line) => {
      const i = line.indexOf('|');
      if (i <= 0) return null;
      const pid = Number(line.slice(0, i).trim());
      return pid ? { pid, cmd: line.slice(i + 1) } : null;
    }).filter(Boolean);
  } catch {
    return [];
  }
}

function killProfile(dir) {
  const pids = pidsUsingDir(dir);
  for (const pid of pids) {
    try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
  }
  return pids.length;
}

/** 等内核写出 DevToolsActivePort，返回 { port, wsPath } */
async function waitDevToolsPort(userDataDir, timeoutMs = 25000) {
  const file = path.join(userDataDir, 'DevToolsActivePort');
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (fs.existsSync(file)) {
      const txt = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
      const port = Number(txt[0]);
      // 端口得真的能连上，才算内核就绪（避免读到上一次留下的旧文件）
      if (port > 0 && await canConnect(port)) return { port, wsPath: txt[1] || '' };
    }
    await sleep(120);
  }
  throw new Error('浏览器调试端口未就绪（内核启动失败或被安全软件拦截）');
}

function canConnect(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const s = require('net').connect({ host, port });
    const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(600, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

const FP_PLATFORM = { win11: 'windows', win10: 'windows', macos14: 'macos', linux: 'linux' };
const FP_OS_VERSION = { win11: '15.0.0', win10: '10.0.0', macos14: '14.5.0', linux: '6.5.0' };

function buildArgs(env, profile, dir, fwdPort, fpKernel, disableSpoof, extraFlags) {
  const args = [
    `--user-data-dir=${dir}`,
    // 用 0 让内核自己挑端口，实际端口从 DevToolsActivePort 读，避免抢端口失败
    '--remote-debugging-port=0',
    '--no-first-run',
    // 同步操作多开同一个站点：保留弹窗策略由 Chromium 默认处理，
    // 但不要让链接强制开成「另一个窗口」（同步只跟得到同一窗口里的新标签）。
    '--disable-popup-window',
    '--no-default-browser-check',
    // 强制结束浏览器后 Chromium 会认为「上次崩溃」，下次启动弹「Restore pages?」气泡。
    // 这两个开关把它关掉（不同版本认的名字不同，都传上）。
    '--disable-session-crashed-bubble',
    '--hide-crash-restore-bubble',
    // 注意：不要加 --disable-blink-features=AutomationControlled
    // 它会让 Chromium 顶部弹出「不受支持的命令行标记」警告条；
    // 而且不传 --enable-automation 时 navigator.webdriver 本来就是 false。
    '--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,CalculateNativeWinOcclusion',
    `--window-size=${profile.window.width},${profile.window.height}`,
    // WebRTC 用 default 让候选正常收集，地址由注入的 webrtcScript 统一改写成代理出口 IP。
    // 不用 default_public_interface_only：它会把 host 候选直接过滤掉，
    // 补丁就没有候选可改，SDP 反而露出「零 host 候选」这个不自然的特征。
    '--webrtc-ip-handling-policy=default',
    '--disable-sync',
    '--dns-prefetch-disable',
  ];

  if (fpKernel) {
    // 内核级指纹：一个 seed 驱动全套（UA/字体/Canvas/Audio/ClientRects/WebGL/时区…）
    args.push(`--fingerprint=${profile.seed}`);
    args.push(`--fingerprint-platform=${FP_PLATFORM[env.os_family] || 'windows'}`);
    args.push(`--fingerprint-platform-version=${FP_OS_VERSION[env.os_family] || '15.0.0'}`);
    args.push('--fingerprint-brand=Chrome');
    args.push(`--fingerprint-hardware-concurrency=${profile.hardware.cores}`);
    args.push(`--timezone=${profile.timezone}`);
    args.push(`--lang=${profile.lang}`);
    args.push(`--accept-lang=${profile.languages.join(',')}`);
    if (disableSpoof) args.push(`--disable-spoofing=${disableSpoof}`);
    // UA 版本对齐当前主流 Chrome：内核是 148，报出去会被当成「太旧的机器」。
    // 开了 UA 伪装就用伪装值（同样已是主流版本），只改 UA 字符串不够，UA-CH 由 uaDataScript 一起改。
    args.push(`--user-agent=${profile.ua || profile.uaModern}`);
  } else {
    args.push(`--lang=${profile.lang}`);
    args.push(`--accept-lang=${profile.languages.join(',')}`);
    if (profile.ua) args.push(`--user-agent=${profile.ua}`);
  }

  if (fwdPort) args.push(`--proxy-server=127.0.0.1:${fwdPort}`);
  // 插件相关开关要放在 URL 前面（URL 必须是最后一个参数）
  if (extraFlags && extraFlags.length) args.push(...extraFlags);
  // fp 内核直接开新标签页：它的反 CDP 补丁要求先有真实导航，否则 Runtime.enable 会挂住
  args.push(fpKernel ? 'chrome://newtab' : 'about:blank');
  return args;
}

/**
 * CDP 的 pipe 通道（--remote-debugging-pipe）
 *
 * 为什么需要它：Chrome 的 `Extensions` 域只在 pipe 上暴露，WebSocket 上会报
 * "Method not available"，所以装插件必须走这条通道。其余命令照旧走 WebSocket，
 * Playwright / Puppeteer 接进来完全不受影响。
 *
 * 注意：pipe 必须一直开着——node 进程退出、pipe 关闭，浏览器会跟着退出。
 */
function makePipe(child) {
  const to = child.stdio[3];
  const from = child.stdio[4];
  if (!to || !from) return null;
  let buf = '';
  let seq = 0;
  const pending = new Map();

  from.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\0')) !== -1) {
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!raw.trim()) continue;
      let m;
      try { m = JSON.parse(raw); } catch { continue; }
      if (m.id && pending.has(m.id)) {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error.message || 'CDP 错误'));
        else p.resolve(m.result);
      }
    }
  });
  const failAll = (e) => {
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  from.on('error', failAll);
  to.on('error', failAll);
  from.on('close', () => failAll(new Error('CDP pipe 已关闭')));

  return {
    send(method, params = {}, timeoutMs = 15000) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          to.write(JSON.stringify({ id, method, params }) + '\0');
        } catch (e) {
          pending.delete(id);
          reject(e);
          return;
        }
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error('CDP pipe 超时：' + method));
          }
        }, timeoutMs);
      });
    },
    close() {
      try { to.end(); } catch {}
      try { from.destroy(); } catch {}
    },
  };
}

/** 把注入脚本挂到一个 page target 上 */
async function injectInto(cdp, sessionId, source) {
  await cdp.send('Page.enable', {}, sessionId).catch(() => {});
  // 不要在这里写任何全局哨兵标记：站点只要检测到那个变量，
  // 一行 `if (window.<标记>) return 'bot'` 就能认出我们。
  // 自检脚本改为直接比对指纹取值，不再依赖页面里的哨兵变量。
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
    source,
    runImmediately: true,
  }, sessionId).catch(() => {});
  // 注意：这里千万不要 Page.reload。
  // 新标签页（比如点问卷弹出的窗口）刚创建时导航还没完成，
  // 一刷新就会把导航打断，页面停在空白。脚本会在页面下次导航时自动生效。
}

/** 域名是否在自动翻译白名单里（支持子域） */
function domainAllowed(url) {
  const list = String(settings.get('translate.domains', '') || '')
    .split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (!list.length) return false;
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return false; }
  return list.some((d) => host === d || host.endsWith('.' + d));
}

/**
 * 自动整页翻译：页面加载完成后，如果开了白名单自动翻译、且域名命中，就翻一次。
 * 翻译本身在 lib/translate.js（服务端发请求，不受站点 CSP 影响）。
 * 这里用惰性 require，避免 launcher ⇄ translate 的循环依赖。
 */
function setupAutoTranslate(cdp, sessionId) {
  const done = new Set();
  cdp.on('Page.loadEventFired', (params, sid) => {
    if (sid !== sessionId) return;
    if (settings.get('translate.auto', 'off') !== 'whitelist') return;
    setTimeout(async () => {
      try {
        const url = await evaluate(cdp, sessionId, 'location.href');
        if (!url || !/^https?:/i.test(url) || done.has(url)) return;
        if (!domainAllowed(url)) return;
        done.add(url);
        const translate = require('./translate');
        const mode = settings.get('translate.mode', 'replace') === 'replace' ? 'replace' : 'bilingual';
        const r = await translate.translatePageSession(cdp, sessionId, { mode });
        audit.add('translate_auto', null, { url, nodes: r && r.nodes, skipped: r && r.skipped });
      } catch { /* 自动翻译失败不能影响浏览 */ }
    }, 1200);
  });
}

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill('SIGTERM');
    }
  } catch {}
}

/** 找出监听某端口的进程（外部内核模式用来停环境） */
function pidOnPort(port) {
  try {
    const out = require('child_process').execSync('netstat -ano', { encoding: 'utf8', windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes('LISTENING')) continue;
      const cols = line.trim().split(/\s+/);
      const local = cols[1] || '';
      if (local.endsWith(':' + port)) return Number(cols[cols.length - 1]) || 0;
    }
  } catch {}
  return 0;
}

/**
 * 外部内核模式：浏览器由别的程序（如 VirtualBrowser 客户端）启动，
 * 它负责内核级指纹，我们只通过 CDP 端口接管。
 */
async function launchExternal(env) {
  const port = Number(env.cdp_port);
  const base = `http://127.0.0.1:${port}`;
  let ver;
  try {
    const r = await fetch(base + '/json/version', { signal: AbortSignal.timeout(4000) });
    ver = await r.json();
  } catch {
    throw new Error(`连不上外部内核的调试端口 ${port}。请先在 VirtualBrowser 里启动该环境，并在「启动参数」里加 --remote-debugging-port=${port}`);
  }
  const wsUrl = ver.webSocketDebuggerUrl;
  const profile = fp.build(env);
  const session = {
    envId: env.id, child: null, fwd: null, cdp: null,
    debugPort: port, wsUrl, profile, problems: [], startedAt: Date.now(), external: true, meta: {},
  };
  running.set(env.id, session);
  envs.setStatus(env.id, 'running', true);
  audit.add('attach', env.id, { port, browser: ver.Browser });

  session.meta = {
    env_id: env.id,
    name: env.name,
    pid: pidOnPort(port),
    debug_port: port,
    ws: { puppeteer: wsUrl, selenium: `127.0.0.1:${port}` },
    proxy: 'external',
    external: true,
    browser: ver.Browser,
    fingerprint: {
      os: profile.osLabel, lang: profile.lang, timezone: profile.timezone,
      ua_mode: profile.uaMode, webgl: profile.webgl.renderer,
    },
    problems: [],
  };
  return session.meta;
}

function cleanup(envId) {
  const s = running.get(envId);
  if (!s) return;
  running.delete(envId);
  try { s.fwd && s.fwd.close(); } catch {}
  try { s.cdp && s.cdp.close(); } catch {}
  try { s.pipe && s.pipe.close(); } catch {}
  try { envs.setStatus(envId, 'idle'); } catch {}

  // 浏览器被关掉（点 X、崩溃）时，同步也要跟着断开，
  // 否则界面会一直显示「同步中」，而实际上窗口已经没了。
  try {
    const sy = require('./sync');
    const st = sy.status();
    if (st.on && (st.master === envId || (st.targets || []).includes(envId))) {
      sy.stop().catch(() => {});
    }
  } catch {}
}

/* ---------- 出口地理校验 ----------
 * 指纹再像，只要「出口 IP 的国家」和「时区/语言」对不上，反欺诈一眼就能看穿
 * （典型：美国问卷 + Asia/Shanghai + zh-CN）。所以启动前必须确认出口国家。
 */
const EGRESS_TTL_MS = 5 * 60 * 1000;
let hostEgressCache = { at: 0, value: null };

/** 本机出口（没有单独代理时，整机 VPN 也走这条），带 5 分钟缓存 */
async function hostEgress() {
  if (Date.now() - hostEgressCache.at < EGRESS_TTL_MS) return hostEgressCache.value;
  let value = null;
  try {
    const r = await fetch(
      'http://ip-api.com/json/?fields=status,countryCode,regionName,city,zip,isp,timezone,query',
      { signal: AbortSignal.timeout(6000) },
    );
    const j = await r.json();
    if (j && j.status === 'success' && j.countryCode) {
      value = {
        cc: String(j.countryCode).toUpperCase(),
        ip: j.query,
        city: j.city,
        region: j.regionName || '',
        zip: j.zip || '',
        isp: j.isp || '',
        tz: j.timezone || '',
      };
    }
  } catch { /* 查不到就返回 null，由调用方决定拦不拦 */ }
  hostEgressCache = { at: Date.now(), value };
  return value;
}

/**
 * 启动环境
 * @returns {Promise<object>} 会话信息（也用于 AdsPower 兼容接口）
 */
async function launch(envId) {
  if (running.has(envId)) {
    return { ...running.get(envId).meta, already: true };
  }

  let env = envs.get(envId);
  if (!env) throw new Error('环境不存在');

  // 外部内核：浏览器已经由别的程序拉起来了，只接管 CDP
  if (env.cdp_port) return launchExternal(env);

  /* ---------- 出口必须可验证 ---------- */
  const requireProxy = settings.get('launch.require_proxy', true) !== false;
  const alignGeo = settings.get('launch.align_geo', true) !== false;
  const alignTz = settings.get('launch.align_tz', true) !== false;
  const proxyRow = env.proxy_id ? proxies.get(env.proxy_id) : null;
  let egressCountry = String((proxyRow && proxyRow.region) || '').split('/')[0].trim().toUpperCase();
  // 出口时区（精确到城市）：代理检测/环境指纹页查到后会写回代理记录
  let exitTz = String((proxyRow && proxyRow.tz) || '').trim();
  let geoProbeError = '';

  if (!env.proxy_id) {
    if (requireProxy) {
      throw new Error(
        '该环境没有绑定代理，已阻止启动：没有代理时出口 IP、时区、语言会互相矛盾，进问卷会被直接判定为高风险。'
        + '请先给环境绑定代理；如果整机走全局 VPN，可在「设置 → 行为」里取消勾选「没有代理时禁止启动」。',
      );
    }
    const host = await hostEgress();
    if (!host || !host.cc) {
      throw new Error('无法确定本机出口国家（网络不通或地理接口不可用），已阻止启动：无法校准时区/语言的环境等同于自曝。');
    }
    egressCountry = host.cc;
    if (host.tz) exitTz = host.tz;
  } else if (alignGeo && (!egressCountry || !exitTz) && proxyRow && proxyRow.url) {
    // 新提取的代理还没检测过，region/tz 都是空的。
    // 启动时经这条代理解析一次出口，否则只能按国家猜时区（美国会猜成纽约，代理其实可能在洛杉矶）。
    try {
      const probe = await checkProxy(proxyRow.url, { timeoutMs: 8000 });
      if (probe && probe.exit_ip) {
        proxies.updateCheck(proxyRow.id, { ...probe, health: 'ok' });
        if (!egressCountry && probe.region) {
          egressCountry = String(probe.region).split('/')[0].trim().toUpperCase();
        }
        if (probe.tz) exitTz = probe.tz;
      }
    } catch (e) {
      // 查不到就用国家的兜底时区，不因为地理接口抽风挡住启动
      geoProbeError = e.message;
    }
  }

  let profile = fp.build(env);

  // 时区/语言与出口国家对不上：默认自动纠正并写回环境，保证指纹长期稳定
  let geoNote = '';
  if (!egressCountry) {
    geoNote = geoProbeError
      ? `经代理查出口失败（${geoProbeError}），无法校准时区/语言`
      : '代理还没测过，出口国家未知，无法校准时区/语言（建议先在「代理」页点一次检测）';
  } else {
    const hint = fp.GEO_HINT[egressCountry];
    if (!hint) {
      geoNote = `出口国家 ${egressCountry} 未收录，无法校准时区/语言`;
    } else if (profile.timezone !== hint[0] || profile.lang !== hint[1]) {
      if (!alignGeo) {
        throw new Error(
          `时区/语言与出口国家不符：出口 ${egressCountry} 应对应 ${hint[0]} / ${hint[1]}，`
          + `当前是 ${profile.timezone} / ${profile.lang}。请修改环境配置，或在「设置 → 行为」里开启自动对齐。`,
        );
      }
      envs.update(env.id, { timezone: hint[0], lang: hint[1] });
      env = { ...env, timezone: hint[0], lang: hint[1] };
      profile = fp.build(env);
      audit.add('align_geo', env.id, {
        country: egressCountry, timezone: hint[0], lang: hint[1],
      });
    }
  }

  // 出口时区（精确到城市）：同一个国家可能有多个时区（美国 ISP 代理可能落在
  // Chicago / New York / Los Angeles），上面「按国家猜」的时区不一定和出口城市一致。
  // 用实测到的出口时区覆盖它，页面里那枚「出口时区与本环境一致」才会是绿的。
  if (alignGeo && alignTz && exitTz && exitTz !== env.timezone) {
    const from = env.timezone;
    envs.update(env.id, { timezone: exitTz });
    env = { ...env, timezone: exitTz };
    profile = fp.build(env);
    audit.add('align_tz', env.id, { from, to: exitTz, country: egressCountry });
  }

  const problems = fp.lint(profile);
  if (geoNote) problems.push(geoNote);
  const exe = resolveExe(env);
  const dir = path.join(PROFILES_DIR, env.id);
  fs.mkdirSync(dir, { recursive: true });

  // 目录被占用说明上次的浏览器还活着（服务重启/崩溃后会这样）：
  // 它的本地转发端口已经没了，界面会报 ERR_PROXY_CONNECTION_FAILED，
  // 而且新进程会直接交给它然后退出，我们永远等不到 DevToolsActivePort。
  if (fs.existsSync(path.join(dir, 'lockfile'))) {
    const n = killProfile(dir);
    if (n) {
      audit.add('kill_orphan', env.id, { pids: n });
      await sleep(800);
    }
  }

  // 清掉上一次留下的端口文件，否则会连到已经退出的旧实例
  try { fs.unlinkSync(path.join(dir, 'DevToolsActivePort')); } catch {}
  fs.writeFileSync(path.join(FP_DIR, env.id + '.json'), JSON.stringify({ profile, problems }, null, 2));

  let fwd = null;
  let proxyUrl = null;
  if (env.proxy_id) {
    const p = proxies.get(env.proxy_id);
    if (p) {
      proxyUrl = p.url;
      fwd = await startForwarder(p.url);
    }
  }

  const fpKernel = isFpKernel(env);
  // 内核能安全跑 canvas 伪装时（随包 148），默认什么都不关：
  // canvas 图像噪声交给内核，比 JS 补丁更难被识别。
  // 内核不安全时（150 那版），保持旧行为：关掉 canvas，由注入层兜底。
  const canvasSafe = fpKernel && kernelCanvasSafe(exe);
  let disableSpoof = fpKernel
    ? (settings.get('kernel.disable_spoofing', canvasSafe ? '' : 'canvas') || '')
    : '';

  // 跨系统画像（Windows 宿主 + macOS/Linux 画像）默认**关掉**字体伪装。
  //
  // 原因（实测修正）：内核的字体伪装是"排他"的——它会把 SimSun / 微软雅黑 /
  // Arial 全部隐藏，只留 macOS 那套字体名。而本机没有 PingFang SC，
  // canvas 因为有独立兜底还能画出汉字（墨迹密度 0.262），但 **DOM 没有兜底**，
  // 结果页面里的中文全部变成方块。对中文运营场景来说这是不可用的。
  //
  // 想要"Mac 画像 + 无方块"，必须先让本机真的有 macOS 那套中文字体
  // （PingFang SC 等），再把这个开关打开。否则建议直接用 win10/win11 画像。
  const hostWin = process.platform === 'win32';
  const winProfile = env.os_family === 'win11' || env.os_family === 'win10';
  const keepFontSpoofCrossOs = settings.get('kernel.font_spoof_crossos', false) === true;
  if (fpKernel && hostWin && !winProfile && !keepFontSpoofCrossOs) {
    const parts = disableSpoof.split(',').filter(Boolean);
    if (!parts.includes('font')) parts.push('font');
    disableSpoof = parts.join(',');
    problems.push('跨系统画像已关闭字体伪装：Windows 字体对该画像可见（本机装好 macOS 字体后可在设置里开启）');
  }
  // 自动填写账号密码（只在保存的那个站点上生效）
  let loginSrc = '';
  if (env.login_user && env.login_pass) {
    let host = '';
    try { host = new URL(env.login_url || env.homepage || '').hostname; } catch { host = ''; }
    if (host) {
      loginSrc = fp.loginFillScript({ host, user: env.login_user, pass: envs.password(env) });
    }
  }

  // canvas 分两种情形：
  //   · 内核可安全伪装（148）→ 图像噪声交给内核，JS 只补 measureText（内核会算成 0）；
  //   · 否则（150）→ 关掉内核 canvas，用 JS 补 getImageData。
  // 两者不能同时开，否则噪声叠加，toDataURL 与 getImageData 会互相矛盾。
  const canvasLayer = fpKernel
    ? (canvasSafe ? fp.measureTextScript() : fp.canvasScript(profile))
    : fp.injectionScript(profile);
  // WebRTC：STUN 走 UDP 不经代理，候选里会带出真实公网/内网 IP。
  // 有代理时把候选地址统一改写成代理出口 IP，内外一致，也不暴露真实地址。
  //
  // 地址必须用「这一刻的真实出口」，不能用库里存的旧值：
  // 代理会话换 IP 之后，若 WebRTC 仍报旧 IP，同一个浏览器就有两个出口，
  // 那是最典型的 VPN 特征——问卷站直接 VPN security terminate。
  let egressIp = (proxyRow && proxyRow.exit_ip) || '';
  if (fwd && proxyRow) {
    const live = await liveEgress(fwd.port);
    if (live) {
      // 1) WebRTC 必须报这一刻的真实出口，否则同一浏览器两个出口 = 典型 VPN 特征
      if (live.ip !== egressIp) {
        audit.add('egress_ip', env.id, { from: egressIp, to: live.ip });
        try {
          proxies.updateCheck(proxyRow.id, {
            health: 'ok', exit_ip: live.ip, region: live.region,
            region_name: live.region, city: live.region.split('/').pop().trim(),
            isp: live.isp, tz: live.tz, hosting: live.hosting,
          });
        } catch {}
      }
      egressIp = live.ip;

      // 2) 时区跟着出口走：代理换了城市而时区还停在旧城市，
      //    「人在旧金山、浏览器设在印第安纳波利斯」同样是 VPN 铁证
      if (alignGeo && alignTz && live.tz && live.tz !== env.timezone) {
        const from = env.timezone;
        envs.update(env.id, { timezone: live.tz });
        env = { ...env, timezone: live.tz };
        profile = fp.build(env);
        audit.add('align_tz', env.id, { from, to: live.tz, country: live.cc, source: 'live' });
      }
    } else if (egressIp) {
      problems.push('没能确认代理当前出口，WebRTC 沿用上次记录的 ' + egressIp + '；若代理已换 IP 会被判成 VPN');
    }
  }
  const rtcLayer = fp.webrtcScript(egressIp);
  // 时区校正可能重建过 profile，指纹快照跟着刷新一次
  try { fs.writeFileSync(path.join(FP_DIR, env.id + '.json'), JSON.stringify({ profile, problems }, null, 2)); } catch {}
  // UA-CH 版本要和 --user-agent 对齐，否则两边版本对不上
  const uaLayer = fp.uaDataScript(profile);
  const source = canvasLayer +
    '\n' + rtcLayer +
    '\n' + uaLayer +
    '\n' + apps.enabledCode() +   // 应用中心里启用的脚本，注入到每个环境的每个页面
    '\n' + loginSrc +             // 平台账号自动填写
    '\n' + (settings.get('ui.block_devtools', true) !== false ? fp.devtoolsGuard() : '');
  // 插件：只有装了启用中的插件才开 pipe（pipe 保活，浏览器随它关闭而退出）
  const extList = extensions.enabledForLaunch();
  const usePipe = extList.length > 0;
  const args = buildArgs(env, profile, dir, fwd ? fwd.port : null, fpKernel, disableSpoof,
    usePipe ? ['--enable-unsafe-extension-debugging', '--remote-debugging-pipe'] : []);

  const child = spawn(exe, args, {
    stdio: usePipe ? ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] : 'ignore',
    detached: false,
  });
  const pipe = usePipe ? makePipe(child) : null;
  const session = {
    envId, child, fwd, cdp: null, pipe, debugPort: 0,
    wsUrl: '', profile, problems, startedAt: Date.now(), meta: {},
  };
  running.set(envId, session);
  envs.setStatus(envId, 'running', true);
  audit.add('start', envId, { exe, proxy: proxyUrl ? 'on' : 'off' });

  let spawnError = '';
  child.on('exit', () => cleanup(envId));
  child.on('error', (e) => { spawnError = e.message; cleanup(envId); });

  try {
    const dt = await waitDevToolsPort(dir);
    session.debugPort = dt.port;
    session.wsUrl = `ws://127.0.0.1:${dt.port}${dt.wsPath || '/devtools/browser'}`;

    const cdp = new CDP(session.wsUrl);
    await cdp.connect(8000);
    session.cdp = cdp;

    // 装插件：必须赶在首个导航之前 —— 扩展的 content script 只对新文档生效
    const loadedExt = [];
    if (pipe && extList.length) {
      for (const x of extList) {
        try {
          const r = await pipe.send('Extensions.loadUnpacked', { path: x.dir }, 20000);
          loadedExt.push({ id: x.id, name: x.name, chrome_id: (r && r.id) || '' });
        } catch (e) {
          loadedExt.push({ id: x.id, name: x.name, error: e.message });
        }
      }
      audit.add('extensions', env.id, { loaded: loadedExt });
    }
    session.extensions = loadedExt;

    await cdp.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});

    // 新标签页（比如点问卷弹出的窗口）也要注入。
    // 注意：这里不能用 Target.setAutoAttach —— 实测它会让弹窗停在 about:blank，
    // 导航被吞掉。改成「发现新标签 → 手动 attach」，弹窗就正常了。
    const injected = new Set();
    const attachAndInject = async (targetId) => {
      if (!targetId || injected.has(targetId)) return;
      injected.add(targetId);
      const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
        .catch(() => ({ sessionId: null }));
      if (sessionId) {
        await injectInto(cdp, sessionId, source);
        setupAutoTranslate(cdp, sessionId);
      }
    };

    cdp.on('Target.targetCreated', async (p) => {
      const info = p.targetInfo;
      if (!info || info.type !== 'page') return;
      await attachAndInject(info.targetId);
    });

    // 已存在的页面
    const { targetInfos = [] } = await cdp.send('Target.getTargets').catch(() => ({ targetInfos: [] }));
    const pages = targetInfos.filter((t) => t.type === 'page');
    for (const t of pages) {
      await attachAndInject(t.targetId);
    }

    // 首个标签页一定要导航一次：注入脚本只对「新文档」生效，
    // 浏览器启动时已经在加载的那份文档拿不到。
    if (pages[0]) {
      const navUrl = env.homepage || (fpKernel ? 'chrome://newtab' : '');
      if (navUrl) {
        const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pages[0].targetId, flatten: true })
          .catch(() => ({ sessionId: null }));
        if (sessionId) cdp.send('Page.navigate', { url: navUrl }, sessionId).catch(() => {});
      }
    }

    // 额外开一个「环境指纹」标签页，显示这个浏览器真实报出来的指纹
    if (settings.get('ui.fp_tab', true) !== false) {
      const port = process.env.PB_PORT || 50325;
      // 把这条代理已记录的地理信息一起带过去：页面自己会再实时查一次，
      // 查不到（代理不通 / 被墙）时就用这里的缓存值兜底。
      const q = new URLSearchParams({ env: env.name });
      if (proxyRow) {
        const cc = String(proxyRow.region || '').split('/')[0].trim();
        if (proxyRow.exit_ip) q.set('ip', proxyRow.exit_ip);
        if (cc) q.set('cc', cc);
        if (proxyRow.region_name) q.set('rn', proxyRow.region_name);
        if (proxyRow.city) q.set('city', proxyRow.city);
        if (proxyRow.zip) q.set('zip', proxyRow.zip);
        if (proxyRow.isp) q.set('isp', proxyRow.isp);
        if (proxyRow.hosting === 1) q.set('dc', '1');
        if (proxyRow.name) q.set('px', proxyRow.name);
      }
      const fpUrl = `http://127.0.0.1:${port}/fp.html?` + q.toString();
      cdp.send('Target.createTarget', { url: fpUrl, background: true }).catch(() => {});
    }

    session.meta = {
      env_id: env.id,
      name: env.name,
      pid: child.pid,
      debug_port: session.debugPort,
      ws: { puppeteer: session.wsUrl, selenium: `127.0.0.1:${session.debugPort}` },
      proxy: proxyUrl ? 'on' : 'off',
      kernel: fpKernel ? 'fingerprint-chromium' : 'vanilla',
      fingerprint: {
        os: profile.osLabel,
        lang: profile.lang,
        timezone: profile.timezone,
        ua_mode: profile.uaMode,
        webgl: profile.webgl.renderer,
      },
      problems,
      extensions: loadedExt,
    };
    return session.meta;
  } catch (e) {
    killTree(child);
    cleanup(envId);
    throw new Error(`${e.message}${spawnError ? '（' + spawnError + '）' : ''}`);
  }
}

async function stop(envId) {
  const s = running.get(envId);
  if (!s) return { stopped: false, reason: '未在运行' };

  // 同步器正用着这个环境的话，先停同步（否则它的 CDP 会指向已关闭的浏览器）
  try {
    const sy = require('./sync');
    const st = sy.status();
    if (st.on && (st.master === envId || st.targets.includes(envId))) await sy.stop();
  } catch {}
  if (s.external) {
    const pid = pidOnPort(s.debugPort);
    if (pid) {
      try { spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch {}
    }
    cleanup(envId);
    audit.add('stop', envId, { external: true, pid });
    return { stopped: true, external: true, pid };
  }

  // 先让浏览器自己正常退出（否则下次启动会弹「Restore pages?」崩溃恢复气泡），
  // 3 秒内没退再强杀。
  let graceful = false;
  if (s.cdp) {
    try {
      await s.cdp.send('Browser.close', {}, null, 2500);
      graceful = true;
    } catch { /* 连接已断或内核不支持，走强杀 */ }
  }
  if (graceful) {
    for (let i = 0; i < 15; i++) {
      if (!s.child || s.child.exitCode !== null) break;
      await sleep(200);
    }
  }
  killTree(s.child);
  cleanup(envId);
  audit.add('stop', envId, { graceful });
  return { stopped: true, graceful };
}

function status(envId) {
  const s = running.get(envId);
  if (!s) return { running: false };
  return { running: true, pid: s.child.pid, debug_port: s.debugPort, started_at: s.startedAt };
}

/**
 * 经本地转发器问一次「当前出口」：IP、时区、地区、ISP、机房标记。
 * 代理会话会换 IP，库里存的可能早就过期了，所以每次启动都以实时值为准。
 * 拿不到就返回 null。
 */
function liveEgress(fwdPort) {
  if (!fwdPort) return Promise.resolve(null);
  return httpViaProxy(fwdPort, 'http://ip-api.com/json/?fields=query,timezone,countryCode,regionName,city,isp,hosting,proxy', 6000)
    .then((r) => {
      const j = JSON.parse(r.body);
      if (!j || !/^\d{1,3}(\.\d{1,3}){3}$/.test(String(j.query || ''))) return null;
      return {
        ip: j.query,
        tz: String(j.timezone || ''),
        cc: String(j.countryCode || ''),
        region: j.city ? j.countryCode + ' / ' + j.city : String(j.countryCode || ''),
        isp: String(j.isp || ''),
        hosting: !!(j.hosting || j.proxy),
      };
    })
    .catch(() => null);
}

function listRunning() {
  return [...running.keys()].map((id) => ({ env_id: id, ...status(id) }));
}

async function stopAll() {
  for (const id of [...running.keys()]) await stop(id);
}

/** 启动时清扫：把上次残留的浏览器进程全杀掉（它们已经失去了代理转发，留着只会报错） */
function sweepOrphans() {
  try {
    if (!fs.existsSync(PROFILES_DIR)) return 0;
    return killProfile(PROFILES_DIR);
  } catch { return 0; }
}

function dirBytes(dir) {
  let total = 0;
  const walk = (d) => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { try { total += fs.statSync(p).size; } catch {} }
    }
  };
  walk(dir);
  return total;
}

/**
 * 删掉环境在磁盘上的东西：浏览器配置目录 + 指纹快照。
 * 一个配置目录动辄几十 MB，不清理的话删掉的环境会一直占着空间。
 * 调用前必须确认环境已停止，否则文件被占用删不干净。
 * @returns {{dir:boolean, fp:boolean, bytes:number, error?:string}}
 */
function removeEnvFiles(envId) {
  const out = { dir: false, fp: false, bytes: 0 };
  if (!envId) return out;

  const dir = path.join(PROFILES_DIR, envId);
  try {
    if (fs.existsSync(dir)) {
      out.bytes = dirBytes(dir);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      out.dir = true;
    }
  } catch (e) {
    out.error = '配置目录没删干净（可能还有进程占用）：' + e.message;
  }

  try {
    const fp = path.join(FP_DIR, envId + '.json');
    if (fs.existsSync(fp)) { fs.unlinkSync(fp); out.fp = true; }
  } catch { /* 指纹快照删不掉不影响使用 */ }

  return out;
}

/**
 * 扫掉无主的配置目录：磁盘上有目录、数据库里已经没有这个环境了。
 * 老版本删环境只删记录不删目录，积下来能占上 GB。
 * 只删没有对应环境的目录，正在用的一个都不碰。
 */
function sweepOrphanDirs() {
  const out = { count: 0, bytes: 0 };
  try {
    if (!fs.existsSync(PROFILES_DIR)) return out;
    const live = new Set(envs.list().map((e) => e.id));
    for (const e of fs.readdirSync(PROFILES_DIR, { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const id = e.name;
      if (live.has(id)) continue;
      const dir = path.join(PROFILES_DIR, id);
      // 刚建的目录留一手：万一记录还没落盘，下一轮再清
      try {
        if (Date.now() - fs.statSync(dir).mtimeMs < 10 * 60 * 1000) continue;
      } catch { continue; }
      const bytes = dirBytes(dir);
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 150 });
        out.count++;
        out.bytes += bytes;
      } catch { /* 有进程占用就下次再说 */ }
    }
    // 指纹快照同理
    try {
      if (fs.existsSync(FP_DIR)) {
        for (const f of fs.readdirSync(FP_DIR)) {
          if (!f.endsWith('.json')) continue;
          if (live.has(f.replace(/\.json$/, ''))) continue;
          try { fs.unlinkSync(path.join(FP_DIR, f)); } catch {}
        }
      }
    } catch { /* 忽略 */ }
  } catch { /* 忽略 */ }
  return out;
}

module.exports = { launch, stop, status, listRunning, stopAll, detectBrowsers, resolveExe, sweepOrphans, hostEgress, pidsUsingDir, chromeProcs, running, removeEnvFiles, dirBytes, sweepOrphanDirs };

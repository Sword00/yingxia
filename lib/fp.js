'use strict';
/**
 * 指纹画像生成 + 页面注入脚本
 *
 * 原则：不是「随机」，而是「自洽」。
 * 一个 seed 决定一整套互相不矛盾的参数，环境创建后永不变（真机指纹是稳定的）。
 */

const CHROME_VERSIONS = [
  '131.0.6778.86', '132.0.6834.84', '133.0.6943.99',
  '134.0.6998.89', '135.0.7049.115', '136.0.7103.94',
];

/**
 * 当前主流 Chrome 版本。
 *
 * 内核是 148，落后现在的主流版本好几个月。市场调研类站点会看 UA 版本：
 * 太旧的浏览器等于在告诉对方「这不是正常用户的机器」——
 * marketxcel 就是拿这条直接把环境判成 RD User Emulator。
 *
 * 所以 UA 和 UA-CH 统一报这个版本，跟着浏览器大版本定期更新。
 */
const MODERN_CHROME = '157.0.4341.60';
const MODERN_MAJOR = MODERN_CHROME.split('.')[0];

const OS = {
  win11: {
    label: 'Windows 11',
    platform: 'Win32',
    uaTpl: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`,
    uaPlatform: 'Windows',
    platformVersion: '15.0.0',
    gpus: [
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1650 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 6600 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ],
    fonts: ['Arial', 'Calibri', 'Cambria', 'Candara', 'Comic Sans MS', 'Consolas', 'Constantia',
      'Corbel', 'Courier New', 'Georgia', 'Impact', 'Lucida Console', 'Microsoft YaHei',
      'Segoe UI', 'SimSun', 'Tahoma', 'Times New Roman', 'Trebuchet MS', 'Verdana'],
    screens: [[1920, 1080, 1], [1920, 1080, 1.25], [1536, 864, 1.25], [2560, 1440, 1], [1366, 768, 1], [1600, 900, 1]],
    cores: [4, 6, 8, 12, 16],
    memory: [8, 16],
  },
  win10: {
    label: 'Windows 10',
    platform: 'Win32',
    uaTpl: (v) => `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`,
    uaPlatform: 'Windows',
    platformVersion: '10.0.0',
    gpus: [
      ['Google Inc. (Intel)', 'ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (NVIDIA)', 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1050 Ti Direct3D11 vs_5_0 ps_5_0, D3D11)'],
      ['Google Inc. (AMD)', 'ANGLE (AMD, AMD Radeon RX 580 Direct3D11 vs_5_0 ps_5_0, D3D11)'],
    ],
    fonts: ['Arial', 'Calibri', 'Cambria', 'Consolas', 'Courier New', 'Georgia', 'Microsoft YaHei',
      'Segoe UI', 'SimSun', 'Tahoma', 'Times New Roman', 'Verdana'],
    screens: [[1920, 1080, 1], [1366, 768, 1], [1600, 900, 1], [1536, 864, 1.25]],
    cores: [4, 6, 8, 12],
    memory: [8, 16],
  },
  macos14: {
    label: 'macOS 14',
    platform: 'MacIntel',
    uaTpl: (v) => `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`,
    uaPlatform: 'macOS',
    platformVersion: '14.5.0',
    gpus: [
      ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)'],
      ['Google Inc. (Apple)', 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2, Unspecified Version)'],
      ['Google Inc. (Intel)', 'ANGLE (Intel, ANGLE Metal Renderer: Intel(R) Iris(TM) Plus Graphics, Unspecified Version)'],
    ],
    fonts: ['Arial', 'Avenir', 'Courier New', 'Georgia', 'Helvetica', 'Helvetica Neue',
      'Menlo', 'Monaco', 'PingFang SC', 'SF Pro Text', 'Times New Roman', 'Verdana'],
    screens: [[1440, 900, 2], [1512, 982, 2], [1728, 1117, 2], [1920, 1080, 1]],
    cores: [8, 10, 12],
    memory: [8, 16],
  },
  linux: {
    label: 'Ubuntu (Linux)',
    platform: 'Linux x86_64',
    uaTpl: (v) => `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${v} Safari/537.36`,
    uaPlatform: 'Linux',
    platformVersion: '6.5.0',
    gpus: [
      ['Google Inc. (Mesa)', 'ANGLE (Mesa, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)'],
      ['Google Inc. (Mesa)', 'ANGLE (Mesa, llvmpipe (LLVM 15.0.7, 256 bits), OpenGL 4.5)'],
    ],
    fonts: ['DejaVu Sans', 'DejaVu Serif', 'Liberation Sans', 'Liberation Serif', 'Noto Sans',
      'Noto Sans CJK SC', 'Ubuntu', 'Ubuntu Mono'],
    screens: [[1920, 1080, 1], [2560, 1440, 1], [1366, 768, 1]],
    cores: [4, 8, 12],
    memory: [8, 16],
  },
};

const LANG_MAP = {
  'zh-CN': ['zh-CN', 'zh'],
  'zh-TW': ['zh-TW', 'zh'],
  'zh-HK': ['zh-HK', 'zh'],
  'en-US': ['en-US', 'en'],
  'en-GB': ['en-GB', 'en'],
  'ja-JP': ['ja-JP', 'ja'],
  'ko-KR': ['ko-KR', 'ko'],
  'de-DE': ['de-DE', 'de'],
  'fr-FR': ['fr-FR', 'fr'],
  'es-ES': ['es-ES', 'es'],
  'ru-RU': ['ru-RU', 'ru'],
  'pt-BR': ['pt-BR', 'pt'],
  'vi-VN': ['vi-VN', 'vi'],
  'th-TH': ['th-TH', 'th'],
  'id-ID': ['id-ID', 'id'],
};

/** 出口国家 -> 时区/语言建议（自动对齐用） */
const GEO_HINT = {
  CN: ['Asia/Shanghai', 'zh-CN'], HK: ['Asia/Hong_Kong', 'zh-HK'], TW: ['Asia/Taipei', 'zh-TW'],
  SG: ['Asia/Singapore', 'en-US'], JP: ['Asia/Tokyo', 'ja-JP'], KR: ['Asia/Seoul', 'ko-KR'],
  US: ['America/New_York', 'en-US'], CA: ['America/Toronto', 'en-US'], GB: ['Europe/London', 'en-GB'],
  DE: ['Europe/Berlin', 'de-DE'], FR: ['Europe/Paris', 'fr-FR'], NL: ['Europe/Amsterdam', 'en-US'],
  ES: ['Europe/Madrid', 'es-ES'], IT: ['Europe/Rome', 'en-US'], RU: ['Europe/Moscow', 'ru-RU'],
  BR: ['America/Sao_Paulo', 'pt-BR'], AU: ['Australia/Sydney', 'en-US'], IN: ['Asia/Kolkata', 'en-US'],
  VN: ['Asia/Ho_Chi_Minh', 'vi-VN'], TH: ['Asia/Bangkok', 'th-TH'], ID: ['Asia/Jakarta', 'id-ID'],
  MY: ['Asia/Kuala_Lumpur', 'en-US'], PH: ['Asia/Manila', 'en-US'], AE: ['Asia/Dubai', 'en-US'],
  TR: ['Europe/Istanbul', 'en-US'], MX: ['America/Mexico_City', 'es-ES'], NG: ['Africa/Lagos', 'en-US'],
};

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tzOffsetFor(tz) {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'longOffset' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    const m = /GMT([+-])(\d{2}):(\d{2})/.exec(part ? part.value : '');
    if (!m) return 0;
    return (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]));
  } catch { return 0; }
}

/** 时区的长名称，如 "Eastern Standard Time"（Date.toString 尾部那个） */
function tzLongName(tz) {
  try {
    const part = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'long' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName');
    return part ? part.value : '';
  } catch { return ''; }
}

/** 生成一个环境的完整指纹画像（纯函数，同 seed 永远同结果） */
function build(env) {
  const os = OS[env.os_family] || OS.win11;
  const rng = mulberry32(Number(env.seed) >>> 0);
  const pick = (arr) => arr[Math.floor(rng() * arr.length) % arr.length];

  const chromeVer = pick(CHROME_VERSIONS);
  const major = chromeVer.split('.')[0];
  const [gpuVendor, gpuRenderer] = pick(os.gpus);
  const cores = pick(os.cores);
  const memory = pick(os.memory);

  // 屏幕必须装得下窗口，否则「窗口比屏幕还大」一眼假
  const wantW = Number(env.width) || 1536;
  const wantH = Number(env.height) || 864;
  let [sw, sh, dpr] = pick(os.screens);
  let winW = wantW;
  let winH = wantH;
  if (sw < wantW + 20 || sh < wantH + 60) {
    const fits = os.screens.filter((s) => s[0] >= wantW + 20 && s[1] >= wantH + 60);
    if (fits.length) {
      [sw, sh, dpr] = pick(fits);
    } else {
      const biggest = os.screens.reduce((a, b) => (b[0] * b[1] > a[0] * a[1] ? b : a));
      [sw, sh, dpr] = biggest;
      winW = Math.min(wantW, sw - 20);
      winH = Math.min(wantH, sh - 80);
    }
  }
  // 任务栏/菜单栏占掉的高度，按系统给个合理值
  const chromeH = env.os_family === 'macos14' ? 25 : 48;

  const lang = env.lang || 'zh-CN';
  const languages = LANG_MAP[lang] || [lang, lang.split('-')[0]];
  const timezone = env.timezone || 'Asia/Shanghai';

  const uaSpoof = env.ua_mode === 'spoof';
  const ua = uaSpoof ? os.uaTpl(chromeVer) : null;

  // 内核模式不伪装 UA 时，内核会用自己的 148 版本号；
  // 统一改成当前主流版本，避免「浏览器太旧」这条特征。
  const uaModern = os.uaTpl(MODERN_CHROME);
  const uaDataModern = {
    brands: [
      { brand: 'Chromium', version: MODERN_MAJOR },
      { brand: 'Google Chrome', version: MODERN_MAJOR },
      { brand: 'Not_A Brand', version: '24' },
    ],
    fullVersionList: [
      { brand: 'Chromium', version: MODERN_CHROME },
      { brand: 'Google Chrome', version: MODERN_CHROME },
      { brand: 'Not_A Brand', version: '24.0.0.0' },
    ],
    platform: os.uaPlatform,
    platformVersion: os.platformVersion,
    fullVersion: MODERN_CHROME,
  };

  const uaData = uaSpoof ? {
    brands: [
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
      { brand: 'Not_A Brand', version: '24' },
    ],
    fullVersionList: [
      { brand: 'Chromium', version: chromeVer },
      { brand: 'Google Chrome', version: chromeVer },
      { brand: 'Not_A Brand', version: '24.0.0.0' },
    ],
    platform: os.uaPlatform,
    platformVersion: os.platformVersion,
    fullVersion: chromeVer,
  } : null;

  return {
    seed: env.seed,
    os: env.os_family,
    osLabel: os.label,
    platform: os.platform,
    chromeVersion: chromeVer,
    ua,
    uaMode: uaSpoof ? 'spoof' : 'native',
    uaData,
    uaModern,
    uaDataModern,
    lang,
    languages,
    timezone,
    tzOffset: tzOffsetFor(timezone),
    tzName: tzLongName(timezone),
    screen: {
      width: sw, height: sh, dpr,
      availWidth: sw,
      availHeight: sh - chromeH,
    },
    window: { width: winW, height: winH },
    hardware: { cores, memory },
    webgl: { vendor: gpuVendor, renderer: gpuRenderer },
    fonts: os.fonts,
    canvasSeed: (Number(env.seed) ^ 0x5f356495) >>> 0,
    audioSeed: (Number(env.seed) ^ 0x1b873593) >>> 0,
  };
}

/**
 * 生成注入到页面的脚本（在页面任何脚本之前执行）
 * 覆盖：语言 / 硬件 / 平台 / 屏幕 / 时区 / WebGL / Canvas / UA-CH
 */
function injectionScript(profile) {
  const P = JSON.stringify({
    lang: profile.lang,
    languages: profile.languages,
    platform: profile.platform,
    timezone: profile.timezone,
    tzOffset: profile.tzOffset,
    tzName: profile.tzName || '',
    screen: profile.screen,
    hardware: profile.hardware,
    webgl: profile.webgl,
    canvasSeed: profile.canvasSeed,
    uaData: profile.uaData,
  });

  return `(function(){
  'use strict';
  var P = ${P};

  /* 改写过的 getter 要伪装成原生函数，否则 get.toString() 一看就是被改过的。
     这套 mask 和 measureTextScript 里的是同一套做法。 */
  var nativeToString = Function.prototype.toString;
  var faked = [];
  function disguise(fn, kind, name){
    try { faked.push({ fn: fn, text: 'function ' + (kind || '') + ' ' + name + '() { [native code] }' }); } catch (e) {}
    return fn;
  }
  try {
    var ts = function toString(){
      for (var i = 0; i < faked.length; i++) if (faked[i].fn === this) return faked[i].text;
      return nativeToString.apply(this, arguments);
    };
    faked.push({ fn: ts, text: 'function toString() { [native code] }' });
    Function.prototype.toString = ts;
  } catch (e) {}

  function def(obj, prop, getter){
    try {
      disguise(getter, 'get', String(prop));
      Object.defineProperty(obj, prop, { get: getter, configurable: true, enumerable: true });
    } catch (e) {}
  }

  /* 1. 语言 */
  def(Navigator.prototype, 'language', function(){ return P.lang; });
  def(Navigator.prototype, 'languages', function(){ return Object.freeze(P.languages.slice()); });

  /* 2. 硬件与平台 */
  def(Navigator.prototype, 'hardwareConcurrency', function(){ return P.hardware.cores; });
  def(Navigator.prototype, 'deviceMemory', function(){ return P.hardware.memory; });
  def(Navigator.prototype, 'platform', function(){ return P.platform; });
  def(Navigator.prototype, 'webdriver', function(){ return false; });

  /* 3. 屏幕 */
  def(Screen.prototype, 'width', function(){ return P.screen.width; });
  def(Screen.prototype, 'height', function(){ return P.screen.height; });
  def(Screen.prototype, 'availWidth', function(){ return P.screen.availWidth; });
  def(Screen.prototype, 'availHeight', function(){ return P.screen.availHeight; });
  def(Screen.prototype, 'colorDepth', function(){ return 24; });
  def(Screen.prototype, 'pixelDepth', function(){ return 24; });
  def(window, 'devicePixelRatio', function(){ return P.screen.dpr; });

  /* 4. 时区：offset + Intl + Date.toString 的时区名 */
  try {
    // 先取真实偏移，用来把时间「挪」到目标时区的墙钟时间
    var realOffset = -Date.prototype.getTimezoneOffset.call(new Date());
    var origToString = Date.prototype.toString;
    var origToTimeString = Date.prototype.toTimeString;

    function pad2(n){ return (n < 10 ? '0' : '') + n; }
    function gmtText(off){
      var a = Math.abs(off);
      return 'GMT' + (off >= 0 ? '+' : '-') + pad2(Math.floor(a / 60)) + pad2(a % 60);
    }
    function shiftDate(dt){
      return new Date(dt.getTime() + (P.tzOffset - realOffset) * 60000);
    }
    function fixZone(s){
      s = s.replace(/GMT[+-]\\d{4}/, gmtText(P.tzOffset));
      if (P.tzName) s = s.replace(/\\([^)]*\\)\\s*$/, '(' + P.tzName + ')');
      return s;
    }

    Date.prototype.getTimezoneOffset = function(){ return -P.tzOffset; };
    Date.prototype.toString = function(){ return fixZone(origToString.call(shiftDate(this))); };
    Date.prototype.toTimeString = function(){ return fixZone(origToTimeString.call(shiftDate(this))); };

    ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'].forEach(function(name){
      var orig = Date.prototype[name];
      Date.prototype[name] = function(locales, options){
        var o = options ? Object.assign({}, options) : {};
        if (!o.timeZone) o.timeZone = P.timezone;
        return orig.call(this, locales, o);
      };
    });

    var OrigDTF = Intl.DateTimeFormat;
    var Patched = function(locales, options){
      var o = options ? Object.assign({}, options) : {};
      if (!o.timeZone) o.timeZone = P.timezone;
      var inst = new OrigDTF(locales, o);
      var ro = inst.resolvedOptions;
      inst.resolvedOptions = function(){
        var r = ro.call(inst); r.timeZone = P.timezone; return r;
      };
      return inst;
    };
    Patched.prototype = OrigDTF.prototype;
    Patched.supportedLocalesOf = OrigDTF.supportedLocalesOf.bind(OrigDTF);
    Intl.DateTimeFormat = Patched;
  } catch (e) {}

  /* 5. WebGL 厂商与渲染器 */
  function patchGL(Ctx){
    if (!Ctx) return;
    var orig = Ctx.prototype.getParameter;
    Ctx.prototype.getParameter = function(p){
      if (p === 37445) return P.webgl.vendor;
      if (p === 37446) return P.webgl.renderer;
      return orig.apply(this, arguments);
    };
  }
  patchGL(window.WebGLRenderingContext);
  patchGL(window.WebGL2RenderingContext);

  /* 6. Canvas 噪声：按环境固定，每次读同一张图结果一致 */
  try {
    var origGID = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function(){
      var d = origGID.apply(this, arguments);
      var s = (P.canvasSeed ^ (d.width * 73856093) ^ (d.height * 19349663)) >>> 0;
      var px = d.data;
      for (var i = 0; i < px.length; i += 4 * 137) {
        s = (s * 1664525 + 1013904223) >>> 0;
        px[i] = (px[i] ^ (s & 1)) & 255;
      }
      return d;
    };
  } catch (e) {}

  /* 7. UA-CH：只有伪装 UA 时才需要，否则保持浏览器原生（更真实） */
  if (P.uaData) {
    var uaData = {
      brands: P.uaData.brands,
      mobile: false,
      platform: P.uaData.platform,
      getHighEntropyValues: function(){
        return Promise.resolve({
          brands: P.uaData.brands,
          fullVersionList: P.uaData.fullVersionList,
          mobile: false,
          platform: P.uaData.platform,
          platformVersion: P.uaData.platformVersion,
          architecture: 'x86',
          bitness: '64',
          model: '',
          uaFullVersion: P.uaData.fullVersion,
          wow64: false
        });
      },
      toJSON: function(){
        return { brands: P.uaData.brands, mobile: false, platform: P.uaData.platform };
      }
    };
    def(Navigator.prototype, 'userAgentData', function(){ return uaData; });
  }
})();`;
}

/** 一致性自检：返回问题列表，空数组表示通过 */
function lint(profile) {
  const problems = [];
  const isMac = profile.os === 'macos14';
  const isWin = profile.os === 'win11' || profile.os === 'win10';

  if (isWin && profile.platform !== 'Win32') problems.push('Windows 画像的 platform 不是 Win32');
  if (isMac && profile.platform !== 'MacIntel') problems.push('macOS 画像的 platform 不是 MacIntel');
  if (isMac && /NVIDIA|Direct3D/.test(profile.webgl.renderer)) problems.push('macOS 画像却报了 Direct3D 显卡');
  if (isWin && /Apple|Metal/.test(profile.webgl.renderer)) problems.push('Windows 画像却报了 Apple/Metal 显卡');
  if (profile.uaMode === 'spoof' && !profile.ua) problems.push('UA 伪装模式但 UA 为空');
  if (profile.tzOffset % 15 !== 0) problems.push('时区偏移不是 15 分钟的整数倍');
  if (profile.window.width > profile.screen.width || profile.window.height > profile.screen.height) {
    problems.push('窗口尺寸大于屏幕尺寸');
  }

  return problems;
}

/**
 * 只注入 Canvas 噪声的极简脚本
 * 用在「内核级指纹」内核上：字体/Audio/时区/UA 都交给内核，
 * 只有 Canvas 因为内核补丁在部分机器上会死锁，用这一层兜底。
 *
 * 注意：内核 canvas 伪装开启时**不要**再用这个脚本，
 * 否则内核噪声 + JS 噪声会叠加，导致 toDataURL 与 getImageData 对不上。
 */
function canvasScript(profile) {
  return `(function(){
  'use strict';
  var SEED = ${Number(profile.canvasSeed) >>> 0} || 1;
  var masked = [];
  function mask(fn, name){ masked.push({ fn: fn, text: 'function ' + name + '() { [native code] }' }); return fn; }
  try {
    var origTS = Function.prototype.toString;
    var ts = function toString(){
      for (var i = 0; i < masked.length; i++) if (masked[i].fn === this) return masked[i].text;
      return origTS.apply(this, arguments);
    };
    masked.push({ fn: ts, text: 'function toString() { [native code] }' });
    Function.prototype.toString = ts;
  } catch (e) {}
  try {
    var orig = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = mask(function getImageData(){
      var d = orig.apply(this, arguments);
      // xorshift32：整个种子都参与，避免只用最低位导致不同环境撞车
      var s = ((SEED ^ (d.width * 73856093) ^ (d.height * 19349663)) >>> 0) || 1;
      var px = d.data;
      for (var i = 0; i < px.length; i += 4 * 97) {
        s ^= (s << 13); s >>>= 0;
        s ^= (s >>> 17);
        s ^= (s << 5);  s >>>= 0;
        var ch = i + (s % 3);                       // 只动 R/G/B，不碰 alpha
        px[ch] = (px[ch] + 1 + ((s >>> 8) % 3)) & 255;  // 加 1~3
      }
      return d;
    }, 'getImageData');
  } catch (e) {}
})();`;
}

/**
 * WebRTC 候选改写
 *
 * WebRTC 的 STUN 走 UDP，UDP 不经过代理，所以候选里会带出真实公网 IP
 * （家里宽带）和真实内网 IP。网站拿它和 HTTP 出口一比，代理立刻暴露。
 *
 * 这里把候选里的地址统一换成代理出口 IP：
 *   · host / srflx 里的真实地址 → 代理 IP
 *   · 端口保留原样（端口本身不指向任何真实位置）
 * 这样 SDP 看起来是「一个正常浏览器，IP 和 HTTP 出口一致」，
 * 既不暴露真实地址，也不会因为零候选而被当成防火墙环境。
 *
 * @param {string} publicIp 代理出口 IP；没有代理时传空，脚本不启用
 */
function webrtcScript(publicIp) {
  const ip = String(publicIp || '').trim();
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return '';
  return `(function(){
  'use strict';
  var FAKE = ${JSON.stringify(ip)};
  var masked = [];
  function mask(fn, name){ masked.push({ fn: fn, text: 'function ' + name + '() { [native code] }' }); return fn; }
  try {
    var origTS = Function.prototype.toString;
    var ts = function toString(){
      for (var i = 0; i < masked.length; i++) if (masked[i].fn === this) return masked[i].text;
      return origTS.apply(this, arguments);
    };
    masked.push({ fn: ts, text: 'function toString() { [native code] }' });
    Function.prototype.toString = ts;
  } catch (e) {}

  var isPrivate = function(a){
    return /^(10\\.|127\\.|169\\.254\\.|192\\.168\\.)/.test(a) ||
           /^172\\.(1[6-9]|2\\d|3[01])\\./.test(a);
  };

  /* 一条候选形如：
     candidate:1 1 udp 2113937151 192.168.1.113 50573 typ host ...
     把 IP 段换成 FAKE，其他原样保留 */
  function rewrite(line){
    if (typeof line !== 'string' || line.indexOf('candidate:') !== 0) return line;
    var parts = line.split(' ');
    // 第 4 位是 IP，第 5 位是端口
    if (parts.length < 6) return line;
    var addr = parts[4];
    if (/^[0-9.]+$/.test(addr) && !isPrivate(addr)) {
      // 已经是公网地址：只要和出口不一致，也换成出口，避免内外对不上
      parts[4] = FAKE;
    } else if (/^[0-9.]+$/.test(addr)) {
      parts[4] = FAKE;
    } else if (/^[0-9a-f:]+\\.local$/i.test(addr)) {
      // mDNS 域名保留，本来就是匿名的
      return line;
    } else {
      parts[4] = FAKE;
    }
    // raddr 后面跟着的源地址同样换掉
    var out = parts.join(' ');
    return out.replace(/raddr [0-9.]+/g, 'raddr 0.0.0.0');
  }

  try {
    var RTC = window.RTCPeerConnection;
    if (!RTC) return;

    /* 1. 拦截 onicecandidate 赋值：包一层，改写后再交给页面 */
    var desc = Object.getOwnPropertyDescriptor(RTC.prototype, 'onicecandidate');
    if (desc && desc.set) {
      Object.defineProperty(RTC.prototype, 'onicecandidate', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function(fn){
          var wrapped = fn;
          if (typeof fn === 'function') {
            wrapped = mask(function onicecandidate(ev){
              try {
                if (ev && ev.candidate && ev.candidate.candidate) {
                  var t = rewrite(ev.candidate.candidate);
                  if (t !== ev.candidate.candidate) {
                    var C = window.RTCIceCandidate || function(o){ return o; };
                    var nc = new C({ candidate: t, sdpMid: ev.candidate.sdpMid, sdpMLineIndex: ev.candidate.sdpMLineIndex, usernameFragment: ev.candidate.usernameFragment });
                    var fake = { type: ev.type, target: ev.target, candidate: nc, currentTarget: ev.currentTarget, srcElement: ev.srcElement };
                    return fn.call(this, fake);
                  }
                }
              } catch (e) {}
              return fn.apply(this, arguments);
            }, 'onicecandidate');
          }
          return desc.set.call(this, wrapped);
        },
      });
    }

    /* 2. addEventListener('icecandidate') 同样处理 */
    var origAdd = RTC.prototype.addEventListener;
    if (origAdd) {
      RTC.prototype.addEventListener = mask(function addEventListener(type, fn, opts){
        if (type === 'icecandidate' && typeof fn === 'function') {
          var wrapped = mask(function(type2, ev){
            try {
              if (ev && ev.candidate && ev.candidate.candidate) {
                var t = rewrite(ev.candidate.candidate);
                if (t !== ev.candidate.candidate) {
                  var C = window.RTCIceCandidate || function(o){ return o; };
                  var nc = new C({ candidate: t, sdpMid: ev.candidate.sdpMid, sdpMLineIndex: ev.candidate.sdpMLineIndex, usernameFragment: ev.candidate.usernameFragment });
                  var fake = { type: ev.type, target: ev.target, candidate: nc, currentTarget: ev.currentTarget, srcElement: ev.srcElement };
                  return fn.call(this, fake);
                }
              }
            } catch (e) {}
            return fn.call(this, ev);
          }, 'icecandidateHandler');
          return origAdd.call(this, type, wrapped, opts);
        }
        return origAdd.apply(this, arguments);
      }, 'addEventListener');
    }

    /* 4. getStats() 里有 address/ip 字段，绕过了候选事件，必须一起改。
       风控常拿它读真实内网/公网地址（Verisoul 就是这条路径拿到的）。 */
    var origStats = RTC.prototype.getStats;
    if (origStats) {
      RTC.prototype.getStats = mask(function getStats(selector){
        var p = origStats.call(this, selector);
        if (!p || typeof p.then !== 'function') return p;
        return p.then(function(report){
          try {
            var fix = function(row){
              if (!row || typeof row !== 'object') return row;
              ['address', 'ip', 'relatedAddress'].forEach(function(k){
                var v = row[k];
                if (typeof v === 'string' && v && /^[0-9.]+$/.test(v)) {
                  row[k] = k === 'relatedAddress' ? '0.0.0.0' : FAKE;
                }
              });
              return row;
            };
            // RTCStatsReport 是 Map 形态，也有 forEach / values
            if (typeof report.forEach === 'function') {
              var updates = [];
              report.forEach(function(v, k){ updates.push([k, fix(v)]); });
              // 能写回就写回；写不了就返回一个同形状的替身
              var wrote = true;
              for (var i = 0; i < updates.length; i++) {
                try { report.set(updates[i][0], updates[i][1]); } catch (e) { wrote = false; break; }
              }
              if (!wrote) {
                var shim = {
                  forEach: function(cb){ report.forEach(function(v, k){ cb(fix(v), k); }); },
                  get: function(k){ return fix(report.get(k)); },
                  values: function(){ var a = []; report.forEach(function(v){ a.push(fix(v)); }); return a[Symbol.iterator](); },
                  keys: function(){ return report.keys(); },
                  entries: function(){ var a = []; report.forEach(function(v, k){ a.push([k, fix(v)]); }); return a[Symbol.iterator](); },
                  size: report.size,
                };
                shim[Symbol.iterator] = shim.entries;
                return shim;
              }
            }
          } catch (e) {}
          return report;
        });
      }, 'getStats');
    }

    /* 5. localDescription 里也带候选，读的时候一并改写 */
    var ld = Object.getOwnPropertyDescriptor(RTC.prototype, 'localDescription');
    if (ld && ld.get) {
      Object.defineProperty(RTC.prototype, 'localDescription', {
        configurable: true,
        enumerable: ld.enumerable,
        get: function(){
          var d = ld.get.call(this);
          if (!d || !d.sdp) return d;
          var sdp = d.sdp
            .replace(/^(a=candidate:.*)$/gm, function(m){ return rewrite(m.replace(/^a=/, '')).replace(/^/, 'a='); })
            .replace(/^(c=IN IP4 )([0-9.]+)$/gm, function(m, p1, p2){
              return isPrivate(p2) || /^[0-9.]+$/.test(p2) ? p1 + FAKE : m;
            });
          try {
            return new RTCSessionDescription({ type: d.type, sdp: sdp });
          } catch (e) { return d; }
        },
      });
    }
  } catch (e) {}
})();`;
}

/**
 * 把 navigator.userAgentData 改成当前主流 Chrome 版本。
 *
 * --user-agent 只改 UA 字符串，UA-CH 仍然报内核的真实版本（148）。
 * 两者版本对不上，比单纯「版本旧」更可疑，所以这里一起改。
 */
function uaDataScript(profile) {
  const D = profile && profile.uaDataModern;
  if (!D) return '';
  return `(function(){
  'use strict';
  var D = ${JSON.stringify(D)};
  var masked = [];
  function mask(fn, name){ masked.push({ fn: fn, text: 'function ' + name + '() { [native code] }' }); return fn; }
  try {
    var origTS = Function.prototype.toString;
    var ts = function toString(){
      for (var i = 0; i < masked.length; i++) if (masked[i].fn === this) return masked[i].text;
      return origTS.apply(this, arguments);
    };
    masked.push({ fn: ts, text: 'function toString() { [native code] }' });
    Function.prototype.toString = ts;
  } catch (e) {}

  try {
    var real = navigator.userAgentData;
    if (!real) return;
    var fake = {
      brands: D.brands.slice(),
      mobile: false,
      platform: D.platform,
      getHighEntropyValues: mask(function getHighEntropyValues(hints){
        return Promise.resolve({
          brands: D.brands.slice(),
          fullVersionList: D.fullVersionList.slice(),
          platform: D.platform,
          platformVersion: D.platformVersion,
          uaFullVersion: D.fullVersion,
          mobile: false,
          architecture: 'x86',
          bitness: '64',
          model: '',
          wow64: false,
        });
      }, 'getHighEntropyValues'),
      toJSON: mask(function toJSON(){
        return { brands: D.brands.slice(), mobile: false, platform: D.platform };
      }, 'toJSON'),
    };
    Object.defineProperty(Navigator.prototype, 'userAgentData', {
      get: mask(function(){ return fake; }, 'get userAgentData'),
      configurable: true, enumerable: true,
    });
  } catch (e) {}
})();`;
}

/**
 * measureText 兜底
 *
 * 内核的「Canvas Text」伪装会把 measureText 的宽度算成 0（148 和 150 都这样）。
 * 0 宽度有两个后果：
 *   1. 所有环境都报 0 —— 又是一条"同一台机器"的信号；
 *   2. Chart.js 之类靠 canvas 量文字的画布会排版错乱。
 * 这里用 DOM 量一遍兜底：DOM 文字不走 canvas 伪装，能量到真实宽度。
 * 顺便把补丁函数的 toString 伪装成原生，避免被一行代码验出来。
 */
function measureTextScript() {
  return `(function(){
  'use strict';
  var masked = [];
  function mask(fn, name){ masked.push({ fn: fn, text: 'function ' + name + '() { [native code] }' }); return fn; }
  try {
    var origTS = Function.prototype.toString;
    var ts = function toString(){
      for (var i = 0; i < masked.length; i++) if (masked[i].fn === this) return masked[i].text;
      return origTS.apply(this, arguments);
    };
    masked.push({ fn: ts, text: 'function toString() { [native code] }' });
    Function.prototype.toString = ts;
  } catch (e) {}

  try {
    var proto = CanvasRenderingContext2D.prototype;
    var orig = proto.measureText;
    proto.measureText = mask(function measureText(text){
      var str = text == null ? '' : String(text);
      var m = orig.apply(this, arguments);
      try {
        // 空串本来就该是 0
        if (!str) return m;
        // 内核 canvas 文字伪装返回的不是精确 0，而是 0.0004 这类"接近 0"的值，
        // 所以不能只判 > 0，必须设一个下限。
        if (m && typeof m.width === 'number' && m.width >= 1) return m;
        var host = document.body || document.documentElement;
        if (!host) return m;
        var span = document.createElement('span');
        span.textContent = str;
        span.style.cssText = 'position:absolute;left:-99999px;top:0;white-space:pre;visibility:hidden;';
        span.style.font = this.font || '10px sans-serif';
        host.appendChild(span);
        var w = span.getBoundingClientRect().width;
        host.removeChild(span);
        if (w > 0) {
          try { Object.defineProperty(m, 'width', { value: w, configurable: true, enumerable: true }); }
          catch (e2) { try { m.width = w; } catch (e3) {} }
        }
      } catch (e4) {}
      return m;
    }, 'measureText');
  } catch (e) {}
})();`;
}

/**
 * 防止误开开发者工具
 * 站点常用 `debugger;` 做反调试：一旦 DevTools 打开，页面会被暂停并弹
 * 「Debugger paused in another tab」，看起来像页面卡死。
 * 这里只拦快捷键（不是安全边界），避免手滑按到 F12。
 */
function devtoolsGuard() {
  return `(function(){
  try {
    document.addEventListener('keydown', function(e){
      var k = String(e.key || '').toUpperCase();
      if (k === 'F12' || (e.ctrlKey && e.shiftKey && (k === 'I' || k === 'J' || k === 'C'))) {
        e.preventDefault(); e.stopPropagation();
      }
    }, true);
  } catch (e) {}
})();`;
}

/**
 * 自动填写账号密码
 * 只在目标站点上生效（按 hostname 匹配），其他网站不会执行任何操作。
 */
function loginFillScript(cred) {
  const host = String(cred.host || '').toLowerCase();
  if (!host || !cred.user || !cred.pass) return '';
  return `(function(){
  var HOST = ${JSON.stringify(host)};
  var USER = ${JSON.stringify(String(cred.user))};
  var PASS = ${JSON.stringify(String(cred.pass))};
  if (!USER || !PASS) return;
  var h = (location.hostname || '').toLowerCase();
  var match = h === HOST || (h.length > HOST.length && h.slice(-(HOST.length + 1)) === '.' + HOST) ||
              (HOST.length > h.length && HOST.slice(-(h.length + 1)) === '.' + h);
  if (!match) return;

  function setVal(el, v) {
    try {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } catch (e) { el.value = v; }
  }

  var tries = 0;
  function fill() {
    tries++;
    var pw = document.querySelector('input[type=password]');
    if (!pw) { if (tries < 25) setTimeout(fill, 400); return; }
    var scope = pw.form || document;
    var inputs = [].slice.call(scope.querySelectorAll('input'));
    var userEl = inputs.filter(function (i) {
      if (i === pw || i.type === 'password' || i.type === 'hidden') return false;
      if (i.type && i.type !== 'text' && i.type !== 'email' && i.type !== 'tel') return false;
      return true;
    })[0];
    if (userEl && !userEl.value) setVal(userEl, USER);
    if (!pw.value) setVal(pw, PASS);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fill, { once: true });
  else fill();
})();`;
}

module.exports = { build, injectionScript, canvasScript, measureTextScript, webrtcScript, uaDataScript, loginFillScript, devtoolsGuard, lint, OS, LANG_MAP, GEO_HINT, tzOffsetFor, MODERN_CHROME };

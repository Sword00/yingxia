'use strict';
/**
 * 数据层：本地 SQLite（node:sqlite，零依赖）
 * 数据全部落在 <项目>/data 下，拷走这个目录就是完整备份。
 */
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = process.env.PB_DATA_DIR || path.join(ROOT, 'data');
const PROFILES_DIR = path.join(DATA_DIR, 'profiles');
const FP_DIR = path.join(DATA_DIR, 'fingerprints');
const EXT_DIR = path.join(DATA_DIR, 'extensions');
for (const d of [DATA_DIR, PROFILES_DIR, FP_DIR, EXT_DIR]) fs.mkdirSync(d, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
CREATE TABLE IF NOT EXISTS env (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  group_name    TEXT NOT NULL DEFAULT '默认',
  seed          INTEGER NOT NULL,
  os_family     TEXT NOT NULL DEFAULT 'win11',
  browser_kind  TEXT NOT NULL DEFAULT 'edge',
  exe_path      TEXT,
  ua_mode       TEXT NOT NULL DEFAULT 'native',
  proxy_id      TEXT,
  lang          TEXT NOT NULL DEFAULT 'zh-CN',
  timezone      TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  width         INTEGER NOT NULL DEFAULT 1536,
  height        INTEGER NOT NULL DEFAULT 864,
  homepage      TEXT NOT NULL DEFAULT '',
  note          TEXT NOT NULL DEFAULT '',
  status        TEXT NOT NULL DEFAULT 'idle',
  cdp_port      INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  last_start_at INTEGER
);

CREATE TABLE IF NOT EXISTS proxy (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  url        TEXT NOT NULL,
  region     TEXT NOT NULL DEFAULT '',
  region_name TEXT NOT NULL DEFAULT '',
  city       TEXT NOT NULL DEFAULT '',
  zip        TEXT NOT NULL DEFAULT '',
  isp        TEXT NOT NULL DEFAULT '',
  hosting    INTEGER,
  tz         TEXT NOT NULL DEFAULT '',
  health     TEXT NOT NULL DEFAULT 'unknown',
  exit_ip    TEXT NOT NULL DEFAULT '',
  latency    INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER
);

CREATE TABLE IF NOT EXISTS audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  ts     INTEGER NOT NULL,
  actor  TEXT NOT NULL DEFAULT 'local',
  action TEXT NOT NULL,
  env_id TEXT,
  detail TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS setting (k TEXT PRIMARY KEY, v TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS user (
  id         TEXT PRIMARY KEY,
  username   TEXT NOT NULL UNIQUE,
  salt       TEXT NOT NULL,
  hash       TEXT NOT NULL,
  role       TEXT NOT NULL DEFAULT 'member',
  created_at INTEGER NOT NULL,
  last_login INTEGER,
  survey_cookie TEXT NOT NULL DEFAULT '',
  proxy_key  TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS session (
  token      TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS app (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  code       TEXT NOT NULL DEFAULT '',
  enabled    INTEGER NOT NULL DEFAULT 1,
  builtin    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- 插件（Chrome 扩展）：解包目录在 data/extensions/<dir>/，启动环境时通过 CDP 装入
CREATE TABLE IF NOT EXISTS extension (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  version    TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL DEFAULT '',   -- store / upload
  store_id   TEXT NOT NULL DEFAULT '',
  dir        TEXT NOT NULL,
  size       INTEGER NOT NULL DEFAULT 0,
  enabled    INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
`);

const now = () => Date.now();
const uid = (p) => p + now().toString(36) + crypto.randomBytes(3).toString('hex');

/* ---------------- 凭据加密（AES-256-GCM，密钥存在 settings 里） ---------------- */
function secretKey() {
  let k = settings.get('secret.key');
  if (!k) {
    k = crypto.randomBytes(32).toString('base64');
    settings.set('secret.key', k);
  }
  return Buffer.from(k, 'base64');
}
function encryptText(text) {
  if (!text) return '';
  try {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', secretKey(), iv);
    const enc = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), enc]).toString('base64');
  } catch { return ''; }
}
function decryptText(b64) {
  if (!b64) return '';
  try {
    const b = Buffer.from(b64, 'base64');
    const iv = b.subarray(0, 12);
    const tag = b.subarray(12, 28);
    const data = b.subarray(28);
    const d = crypto.createDecipheriv('aes-256-gcm', secretKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return ''; }
}

/* 轻量迁移：老库补列 */
(function migrate() {
  const cols = db.prepare('PRAGMA table_info(env)').all().map((c) => c.name);
  if (!cols.includes('cdp_port')) db.exec('ALTER TABLE env ADD COLUMN cdp_port INTEGER');
  if (!cols.includes('login_url')) db.exec("ALTER TABLE env ADD COLUMN login_url TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('login_user')) db.exec("ALTER TABLE env ADD COLUMN login_user TEXT NOT NULL DEFAULT ''");
  if (!cols.includes('login_pass')) db.exec("ALTER TABLE env ADD COLUMN login_pass TEXT NOT NULL DEFAULT ''");

  const ucols = db.prepare('PRAGMA table_info(user)').all().map((c) => c.name);
  if (!ucols.includes('survey_cookie')) db.exec("ALTER TABLE user ADD COLUMN survey_cookie TEXT NOT NULL DEFAULT ''");
  if (!ucols.includes('proxy_key')) db.exec("ALTER TABLE user ADD COLUMN proxy_key TEXT NOT NULL DEFAULT ''");

  // 代理的地理信息（环境指纹页要显示 IP / 地区 / 邮编）
  const pcols = db.prepare('PRAGMA table_info(proxy)').all().map((c) => c.name);
  if (!pcols.includes('region_name')) db.exec("ALTER TABLE proxy ADD COLUMN region_name TEXT NOT NULL DEFAULT ''");
  if (!pcols.includes('city')) db.exec("ALTER TABLE proxy ADD COLUMN city TEXT NOT NULL DEFAULT ''");
  if (!pcols.includes('zip')) db.exec("ALTER TABLE proxy ADD COLUMN zip TEXT NOT NULL DEFAULT ''");
  if (!pcols.includes('isp')) db.exec("ALTER TABLE proxy ADD COLUMN isp TEXT NOT NULL DEFAULT ''");
  if (!pcols.includes('hosting')) db.exec('ALTER TABLE proxy ADD COLUMN hosting INTEGER');
  if (!pcols.includes('tz')) db.exec("ALTER TABLE proxy ADD COLUMN tz TEXT NOT NULL DEFAULT ''");

  // 早先建的环境可能指向系统 Edge/Chrome；现在产品自带内核，统一迁过来
  const kernelExe = path.join(ROOT, 'kernel', 'chrome.exe');
  if (fs.existsSync(kernelExe)) {
    const r = db.prepare(
      "UPDATE env SET browser_kind = 'fpchromium' WHERE browser_kind IN ('edge','chrome') AND (exe_path IS NULL OR exe_path = '')"
    ).run();
    if (r && r.changes) console.log('  已把 ' + r.changes + ' 个环境切换到自带内核');
  }
})();

/* ---------------- 环境 ---------------- */
const envs = {
  list() {
    return db.prepare('SELECT * FROM env ORDER BY created_at DESC').all();
  },
  get(id) {
    return db.prepare('SELECT * FROM env WHERE id = ?').get(id) || null;
  },
  create(input) {
    const id = input.id || uid('e_');
    const t = now();
    const seed = Number.isInteger(input.seed) ? input.seed : crypto.randomInt(1, 2 ** 31 - 1);
    db.prepare(`INSERT INTO env
      (id,name,group_name,seed,os_family,browser_kind,exe_path,ua_mode,proxy_id,lang,timezone,width,height,homepage,note,
       login_url,login_user,login_pass,status,cdp_port,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'idle',?,?,?)`).run(
      id,
      input.name || '未命名环境',
      input.group_name || '默认',
      seed,
      input.os_family || 'win11',
      input.browser_kind || 'fpchromium',   // 产品自带内核，默认就用它
      input.exe_path || null,
      input.ua_mode || 'native',
      input.proxy_id || null,
      input.lang || 'zh-CN',
      input.timezone || 'Asia/Shanghai',
      Number(input.width) || 1536,
      Number(input.height) || 864,
      input.homepage || '',
      input.note || '',
      input.login_url || '',
      input.login_user || '',
      encryptText(input.login_pass || ''),
      input.cdp_port ? Number(input.cdp_port) : null,
      t, t
    );
    return envs.get(id);
  },
  update(id, patch) {
    const cur = envs.get(id);
    if (!cur) return null;
    const fields = ['name', 'group_name', 'os_family', 'browser_kind', 'exe_path', 'ua_mode',
      'proxy_id', 'lang', 'timezone', 'width', 'height', 'homepage', 'note', 'cdp_port',
      'login_url', 'login_user'];
    const sets = [];
    const vals = [];
    for (const f of fields) {
      if (patch[f] !== undefined) { sets.push(`${f} = ?`); vals.push(patch[f]); }
    }
    // 密码单独处理：传了非空才覆盖，空字符串表示「不改」
    if (patch.login_pass !== undefined && patch.login_pass !== null && String(patch.login_pass).length > 0) {
      sets.push('login_pass = ?');
      vals.push(encryptText(patch.login_pass));
    }
    if (!sets.length) return cur;
    sets.push('updated_at = ?'); vals.push(now());
    vals.push(id);
    db.prepare(`UPDATE env SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return envs.get(id);
  },
  setStatus(id, status, touchStart) {
    if (touchStart) {
      db.prepare('UPDATE env SET status = ?, last_start_at = ? WHERE id = ?').run(status, now(), id);
    } else {
      db.prepare('UPDATE env SET status = ? WHERE id = ?').run(status, id);
    }
  },
  remove(id) {
    db.prepare('DELETE FROM env WHERE id = ?').run(id);
  },
  /** 取明文密码（只在注入自动填写脚本时用） */
  password(env) {
    return decryptText(env && env.login_pass);
  },
};

/* ---------------- 代理 ---------------- */
const proxies = {
  list() {
    return db.prepare('SELECT * FROM proxy ORDER BY name').all();
  },
  get(id) {
    return db.prepare('SELECT * FROM proxy WHERE id = ?').get(id) || null;
  },
  create(input) {
    const id = uid('p_');
    db.prepare('INSERT INTO proxy (id,name,url,region,health) VALUES (?,?,?,?,?)').run(
      id, input.name || '未命名代理', input.url, input.region || '', 'unknown');
    return proxies.get(id);
  },
  updateCheck(id, geo) {
    const { health, exit_ip, latency, region } = geo || {};
    // 地理信息按字段覆盖：查不到时保留上一次的值，不要清空
    db.prepare(`UPDATE proxy SET health=?, exit_ip=?, latency=?,
        region      = COALESCE(?, region),
        region_name = COALESCE(?, region_name),
        city        = COALESCE(?, city),
        zip         = COALESCE(?, zip),
        isp         = COALESCE(?, isp),
        hosting     = COALESCE(?, hosting),
        tz          = COALESCE(?, tz),
        checked_at  = ?
      WHERE id = ?`)
      .run(
        health, exit_ip || '', latency || 0,
        region || null,
        geo.region_name || null,
        geo.city || null,
        geo.zip || null,
        geo.isp || null,
        geo.hosting === undefined ? null : (geo.hosting ? 1 : 0),
        geo.tz || null,
        now(), id,
      );
  },
  remove(id) {
    db.prepare('DELETE FROM proxy WHERE id = ?').run(id);
  },
};

/* ---------------- 插件（Chrome 扩展） ---------------- */
const extensions = {
  list() {
    return db.prepare('SELECT * FROM extension ORDER BY created_at DESC').all();
  },
  get(id) {
    return db.prepare('SELECT * FROM extension WHERE id = ?').get(id) || null;
  },
  create(row) {
    const id = row.id || uid('x_');
    db.prepare(`INSERT INTO extension (id,name,version,source,store_id,dir,size,enabled,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(
      id, row.name || '未命名插件', row.version || '', row.source || '',
      row.store_id || '', row.dir || id, row.size || 0,
      row.enabled === 0 ? 0 : 1, now());
    return extensions.get(id);
  },
  setEnabled(id, on) {
    db.prepare('UPDATE extension SET enabled = ? WHERE id = ?').run(on ? 1 : 0, id);
  },
  remove(id) {
    db.prepare('DELETE FROM extension WHERE id = ?').run(id);
  },
};

/* ---------------- 审计 ---------------- */
const audit = {
  add(action, envId, detail, actor = 'local') {
    db.prepare('INSERT INTO audit (ts,actor,action,env_id,detail) VALUES (?,?,?,?,?)')
      .run(now(), actor, action, envId || null, typeof detail === 'string' ? detail : JSON.stringify(detail || {}));
  },
  list(limit = 200) {
    return db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(limit);
  },
};

/* ---------------- 设置 ---------------- */
const settings = {
  get(k, dflt = null) {
    const r = db.prepare('SELECT v FROM setting WHERE k = ?').get(k);
    if (!r) return dflt;
    try { return JSON.parse(r.v); } catch { return r.v; }
  },
  set(k, v) {
    db.prepare('INSERT INTO setting (k,v) VALUES (?,?) ON CONFLICT(k) DO UPDATE SET v = excluded.v')
      .run(k, JSON.stringify(v));
    return v;
  },
  all() {
    const out = {};
    for (const r of db.prepare('SELECT k,v FROM setting').all()) {
      try { out[r.k] = JSON.parse(r.v); } catch { out[r.k] = r.v; }
    }
    return out;
  },
};

/* ---------------- 账号 / 会话 ---------------- */
function hashPassword(pw, salt) {
  return crypto.scryptSync(String(pw), salt, 32).toString('hex');
}

const users = {
  list() {
    return db.prepare('SELECT id, username, role, created_at, last_login FROM user ORDER BY created_at').all();
  },
  getByName(name) {
    return db.prepare('SELECT * FROM user WHERE username = ?').get(name) || null;
  },
  getById(id) {
    return db.prepare('SELECT * FROM user WHERE id = ?').get(id) || null;
  },
  create({ username, password, role }) {
    const salt = crypto.randomBytes(12).toString('hex');
    const id = uid('u_');
    db.prepare('INSERT INTO user (id, username, salt, hash, role, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, username, salt, hashPassword(password, salt), role || 'member', now());
    return users.getById(id);
  },
  setPassword(id, password) {
    const salt = crypto.randomBytes(12).toString('hex');
    db.prepare('UPDATE user SET salt = ?, hash = ? WHERE id = ?').run(salt, hashPassword(password, salt), id);
  },
  setRole(id, role) {
    db.prepare('UPDATE user SET role = ? WHERE id = ?').run(role === 'admin' ? 'admin' : 'member', id);
  },
  verify(username, password) {
    const u = users.getByName(username);
    if (!u) return null;
    const h = hashPassword(password, u.salt);
    if (h.length !== u.hash.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(h, 'hex'), Buffer.from(u.hash, 'hex'))) return null;
    db.prepare('UPDATE user SET last_login = ? WHERE id = ?').run(now(), u.id);
    return u;
  },
  remove(id) {
    db.prepare('DELETE FROM user WHERE id = ?').run(id);
    db.prepare('DELETE FROM session WHERE user_id = ?').run(id);
  },
  count() {
    return db.prepare('SELECT COUNT(*) c FROM user').get().c;
  },
  /** 平台（survey-hub）登录后拿到的会话 Cookie，加密存起来 */
  setSurveyCookie(id, cookie) {
    db.prepare('UPDATE user SET survey_cookie = ? WHERE id = ?').run(encryptText(cookie || ''), id);
  },
  getSurveyCookie(id) {
    const r = db.prepare('SELECT survey_cookie FROM user WHERE id = ?').get(id);
    return r ? decryptText(r.survey_cookie) : '';
  },
  /** 云枢 Key：每个账号自己填一把，加密存 */
  setProxyKey(id, key) {
    db.prepare('UPDATE user SET proxy_key = ? WHERE id = ?').run(encryptText(String(key || '').trim()), id);
  },
  getProxyKey(id) {
    const r = db.prepare('SELECT proxy_key FROM user WHERE id = ?').get(id);
    return r ? decryptText(r.proxy_key) : '';
  },
};

const sessions = {
  create(userId, days = 7) {
    const token = crypto.randomBytes(24).toString('hex');
    const t = now();
    db.prepare('INSERT INTO session (token, user_id, created_at, expires_at) VALUES (?,?,?,?)')
      .run(token, userId, t, t + days * 86400000);
    return token;
  },
  user(token) {
    if (!token) return null;
    const s = db.prepare('SELECT * FROM session WHERE token = ?').get(token);
    if (!s) return null;
    if (s.expires_at < now()) { db.prepare('DELETE FROM session WHERE token = ?').run(token); return null; }
    return users.getById(s.user_id);
  },
  remove(token) {
    db.prepare('DELETE FROM session WHERE token = ?').run(token);
  },
};

/* ---------------- 应用（注入脚本） ---------------- */
const apps = {
  list() {
    return db.prepare('SELECT * FROM app ORDER BY builtin DESC, created_at').all();
  },
  get(id) {
    return db.prepare('SELECT * FROM app WHERE id = ?').get(id) || null;
  },
  create({ name, description, code, enabled, builtin }) {
    const id = uid('a_');
    db.prepare('INSERT INTO app (id,name,description,code,enabled,builtin,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, name, description || '', code || '', enabled === false ? 0 : 1, builtin ? 1 : 0, now());
    return apps.get(id);
  },
  setEnabled(id, on) {
    db.prepare('UPDATE app SET enabled = ? WHERE id = ?').run(on ? 1 : 0, id);
  },
  remove(id) {
    db.prepare('DELETE FROM app WHERE id = ? AND builtin = 0').run(id);
  },
  /** 所有启用应用的代码拼成一段，供注入用 */
  enabledCode() {
    const rows = db.prepare("SELECT id, name, code FROM app WHERE enabled = 1 AND code <> ''").all();
    if (!rows.length) return '';
    // 注入发生在 document_start，此时 documentElement 可能还没就绪，
    // 所以每个应用都包一层：能跑就立刻跑，跑不了等 DOMContentLoaded。
    // 「只跑一次」的标记必须按应用区分：注入可能触发多次，但共用一个标记会让
    // 第一个应用跑完后，后面所有应用都在守卫处直接 return。
    return rows.map((r) => {
      const label = String(r.name).replace(/\*\//g, '*\\/');
      const name = JSON.stringify(String(r.name));
      return `/* app: ${label} */
(function(){
  var k = ${JSON.stringify('__pbAppsRan_' + r.id)};
  if (window[k]) return;
  window[k] = 1;
  function __run(){
    try{
${r.code}
    }catch(e){ console.warn('app error: ' + ${name}, e); }
  }
  if (document.documentElement) { __run(); }
  else { document.addEventListener('DOMContentLoaded', __run, { once: true }); }
})();`;
    }).join('\n');
  },
};

/* ---------------- 首次运行：默认管理员 + 内置应用 ---------------- */
(function seed() {
  // 不再创建内置 admin：管理员身份由「管理员账号名单」决定（名单存在本机设置里，用平台账号登录）。
  // 老库里如果还留着从没改过密码的 admin，直接清掉——默认密码是个安全隐患。
  try {
    const legacy = users.getByName('admin');
    if (legacy && users.verify('admin', 'admin123')) {
      db.prepare('DELETE FROM user WHERE id = ?').run(legacy.id);
      console.log('  已删除默认账号 admin（默认密码是安全隐患，请用平台账号登录）');
    }
  } catch { /* 校验失败就跳过 */ }

  // 升级迁移：名单以前是代码里的默认值，现在只认本机设置。老库没存过名单时，
  // 用库里已经是管理员的账号把它固化下来，免得升级后没人能进设置页。
  try {
    if (settings.get('auth.admins') === null) {
      const admins = db.prepare("SELECT username FROM user WHERE role = 'admin' ORDER BY created_at").all();
      if (admins.length) settings.set('auth.admins', admins.map((a) => a.username).join(','));
    }
  } catch { /* 迁移失败不影响启动 */ }

  if (users.count() === 0) {
    console.log('  还没有账号：用平台账号登录，登录后会自动建号；第一个登录的账号成为管理员');
  }
  const has = (name) => db.prepare('SELECT COUNT(*) c FROM app WHERE builtin = 1 AND name = ?').get(name).c > 0;

  /* 划词翻译：Google 翻译优先（CORS 友好的 clients5 端点），失败再退 MyMemory。
   * 老版本装过的库要就地升级（保留用户的启用状态），所以用 UPDATE 而不是删了重建。 */
  const TR_APP = {
    name: '划词翻译',
    description: '选中文字自动翻译（英→中、中→英）。整页翻译和「插件」里的 Google 翻译已覆盖同类需求，按需启用',
    code: `/* __pbTrV3 */
var box, txt, meta;
function ensureBox() {
  if (box) return box;
  box = document.createElement('div');
  box.style.cssText = 'position:fixed;left:14px;bottom:14px;z-index:2147483647;max-width:440px;' +
    'background:#1b2130;color:#e6ebf5;font:13px/1.65 system-ui,sans-serif;padding:10px 13px;' +
    'border-radius:8px;box-shadow:0 8px 28px rgba(0,0,0,.45);border:1px solid #2c3444;display:none';
  txt = document.createElement('div');
  meta = document.createElement('div');
  meta.style.cssText = 'margin-top:6px;font-size:11px;color:#8b94a7;display:none';
  box.appendChild(txt);
  box.appendChild(meta);
  document.documentElement.appendChild(box);
  return box;
}
function render(text, note) {
  ensureBox();
  txt.textContent = text;
  meta.textContent = '';
  if (note && note.nodeType) meta.appendChild(note);
  else if (note) meta.textContent = note;
  meta.style.display = note ? 'block' : 'none';
  box.style.display = 'block';
}
/* 站点有 CSP（connect-src 不含外域）时页面内请求会被直接拦掉，Google 也一样。
 * 这时给一个「在 Google 翻译中打开」的链接：那是导航，不受 connect-src 限制。 */
function googleLink(text, tl) {
  return 'https://translate.google.com/?op=translate&sl=auto&tl=' + tl + '&text=' + encodeURIComponent(text);
}
function withTimeout(p, ms) {
  return new Promise(function (resolve, reject) {
    var t = setTimeout(function () { reject(new Error('请求超时')); }, ms);
    p.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
  });
}
/* Google：client=gtx 的 translate_a/single，返回 [[["译文","原文",...],...],...] */
function googleTranslate(host, q, tl) {
  var u = 'https://' + host + '/translate_a/single?client=gtx&dt=t&sl=auto&tl=' + tl + '&q=' + encodeURIComponent(q);
  return withTimeout(fetch(u, { credentials: 'omit' }).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }), 7000).then(function (j) {
    if (!j || !Array.isArray(j[0])) throw new Error('返回格式不对');
    var out = '';
    for (var i = 0; i < j[0].length; i++) if (j[0][i] && j[0][i][0]) out += j[0][i][0];
    if (!out) throw new Error('空结果');
    return out;
  });
}
function myMemory(q, pair) {
  return withTimeout(fetch('https://api.mymemory.translated.net/get?langpair=' + encodeURIComponent(pair) +
    '&q=' + encodeURIComponent(q)).then(function (r) {
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }), 7000).then(function (j) {
    var t = j && j.responseData && j.responseData.translatedText;
    if (!t) throw new Error('空结果');
    if (/MYMEMORY WARNING/i.test(t)) throw new Error('免费额度已用完');
    return t;
  });
}
async function translate(q, tl, pair) {
  try { return { text: await googleTranslate('clients5.google.com', q, tl), by: 'Google 翻译' }; } catch (e1) { /* 换下一个 */ }
  try { return { text: await googleTranslate('translate.googleapis.com', q, tl), by: 'Google 翻译' }; } catch (e2) { /* 换下一个 */ }
  return { text: await myMemory(q, pair), by: 'MyMemory' };
}
document.addEventListener('mouseup', function (e) {
  if (box && box.contains(e.target)) return;
  var sel = String(window.getSelection() || '').trim();
  if (sel.length < 2 || sel.length > 800) return;
  var isZh = /[\\u4e00-\\u9fa5]/.test(sel);
  var tl = isZh ? 'en' : 'zh-CN';
  var pair = isZh ? 'zh-CN|en' : 'en|zh-CN';
  var seq = (window.__pbTrSeq = (window.__pbTrSeq || 0) + 1);
  var t0 = Date.now();
  render('翻译中…', '');
  translate(sel, tl, pair).then(function (r) {
    if (seq !== window.__pbTrSeq) return;
    render(r.text, 'via ' + r.by);
  }).catch(function (err) {
    if (seq !== window.__pbTrSeq) return;
    // 几毫秒内就失败 = 被站点 CSP 拦了（不是网络问题）；慢失败才是网络
    var fast = Date.now() - t0 < 900;
    var a = document.createElement('a');
    a.href = googleLink(sel, tl);
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = '在 Google 翻译中打开 ↗';
    a.style.cssText = 'color:#7fb0ff;text-decoration:none';
    render('翻译失败：' + (fast ? '此站点禁止页面内请求（CSP）' : '网络不通，检查代理'),
      a);
  });
});
document.addEventListener('mousedown', function (e) {
  if (box && !box.contains(e.target)) box.style.display = 'none';
}, true);`,
  };

  const oldTr = db.prepare("SELECT id, code, enabled, description FROM app WHERE builtin = 1 AND name = ?").get(TR_APP.name);
  if (oldTr && !String(oldTr.code).includes('__pbTrV3')) {
    db.prepare('UPDATE app SET code = ?, description = ? WHERE id = ?')
      .run(TR_APP.code, TR_APP.description, oldTr.id);
    console.log('  已升级内置应用：划词翻译（改用 Google 翻译）');
  } else if (oldTr && oldTr.description !== TR_APP.description) {
    // 只更新说明文字，保留用户的启用状态
    db.prepare('UPDATE app SET description = ? WHERE id = ?').run(TR_APP.description, oldTr.id);
  }

  if (!has('页面暗色模式')) {
    apps.create({
      name: '页面暗色模式',
      description: '把任意网页转成深色，对图片视频同样生效',
      enabled: false,
      builtin: true,
      code: `var s = document.createElement('style');
s.textContent = 'html{filter:invert(1) hue-rotate(180deg)!important;background:#fff!important}' +
  'img,video,canvas,iframe,picture{filter:invert(1) hue-rotate(180deg)!important}';
document.documentElement.appendChild(s);`,
    });
  }

  if (!has(TR_APP.name)) {
    apps.create({
      name: TR_APP.name,
      description: TR_APP.description,
      enabled: false,
      builtin: true,
      code: TR_APP.code,
    });
  }
})();

module.exports = { db, DATA_DIR, PROFILES_DIR, FP_DIR, EXT_DIR, envs, proxies, audit, settings, users, sessions, apps, extensions, uid };

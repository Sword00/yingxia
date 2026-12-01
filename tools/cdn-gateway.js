'use strict';
/**
 * cdn.js 网关协议（服务端实现，跑在 yx.zyxinxi.com 上）
 *
 * 客户端（影匣本机服务）这样调：
 *   GET /cdn.js?act=anon&c=<云枢Key>&f=<设备指纹>&v=<版本>
 *
 * 两种结果：
 *   影匣还没跟任何平台账号绑定 → CDN_JS_PLACEHOLDER（客户端提示「去公众号绑定」）
 *   已绑定某个平台账号         → 这段 JS 里带着该账号的 Key，客户端拿来用
 *
 * 这个文件是给营销站后端直接 require 的：app.get('/cdn.js', cdnHandler) 即可。
 * 依赖：survey-hub 的 PG（survey_hub 库）+ IP站（云枢）的 keys 表。
 */
const crypto = require('crypto');
const { Client } = require('pg');

/* 绑定信息存在营销站自己的库里（fp schema），只记：Key → 平台账号、设备指纹、绑定时间 */
const PG = {
  host: '127.0.0.1',
  port: 5432,
  user: 'survey',
  database: 'survey_hub',
};
const FP_SCHEMA = 'fp';
/** 云枢（IP站）的库：用来把 Key 换成绑定记录 */
const IPGW_DB = process.env.IPGW_DB || '/www/wwwroot/ip.zyxinxi.com/data/ipgw.db';

let pool = null;
function db() {
  if (!pool) pool = new Client(PG);
  return pool;
}

/**
 * 输出：一段 JS。
 * 客户端只认里面的 CDN_JS_PLACEHOLDER；其余字段是给平台后台和日志看的。
 */
const PLACEHOLDER = 'CDN_JS_PLACEHOLDER';

function js(payload) {
  return `/* cdn.js */window.__CDN_JS__=${JSON.stringify(payload)};`;
}

/** 把一段 cdn.js 的结果包成「给客户端看的」：未绑定返回占位，绑定返回带账号 */
function render(binding) {
  if (!binding) return PLACEHOLDER;
  return js({
    placeholder: PLACEHOLDER,
    account: binding.account,
    accountId: binding.accountId,
    boundAt: binding.boundAt,
    requestCount: binding.requestCount,
    lastRequestAt: binding.lastRequestAt,
  });
}

async function cdnHandler(req, res) {
  // 这个路由也服务营销站的普通浏览（不带参数），所以不要返回 404
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  const url = new URL(req.url, 'http://x');
  const act = url.searchParams.get('act') || '';
  const key = (url.searchParams.get('c') || '').trim();
  const fp = (url.searchParams.get('f') || '').trim();

  // ping：只留一行访问日志
  if (act === 'ping') {
    res.end('/*pong*/');
    return;
  }
  // anon：核心入口
  if (act === 'anon') {
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(key) || !/^[a-f0-9]{16,64}$/i.test(fp)) {
      res.statusCode = 400;
      res.end('/*bad request*/');
      return;
    }
    try {
      const binding = await lookupBinding(key, fp);
      res.end(render(binding));
    } catch (e) {
      console.error('[cdn] lookup failed:', e.message);
      res.end(PLACEHOLDER);
    }
    return;
  }
  // 普通访问：给一段无害的说明
  res.end('/* 影匣设备代理网关 */');
}

/** 查：这个 Key 有没有被公众号绑定到某个平台账号 */
async function lookupBinding(key, fp) {
  const row = await db().query(
    `select b.account, b.account_id, b.bound_at, b.request_count, b.last_request_at
       from ${FP_SCHEMA}.account c
       join ${FP_SCHEMA}.cdn_binding b on b.key_id = c.key_id and b.account_id = c.account_id
      where c.key_hash = $1`,
    [crypto.createHash('sha256').update(key.toLowerCase()).digest('hex')],
  ).catch(() => ({ rows: [] }));
  return row.rows[0] || null;
}

/** 设备指纹：由客户端按「机器唯一信息」算出来的稳定哈希，服务端只存不解析 */
function fingerprint(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32);
}

module.exports = {
  cdnHandler,
  lookupBinding,
  fingerprint,
  PLACEHOLDER: 'CDN_JS_PLACEHOLDER',
  /** 建表：跑一次即可 */
  async migrate() {
    await db().query(`create schema if not exists ${FP_SCHEMA}`);
    await db().query(`create table if not exists ${FP_SCHEMA}.account (
      account_id text primary key,
      account text not null,
      key_id text not null unique,
      key_hash text not null unique,
      enabled boolean not null default true,
      created_at timestamptz not null default now()
    )`);
    await db().query(`create table if not exists ${FP_SCHEMA}.cdn_binding (
      key_id text primary key,
      account_id text not null,
      bound_at timestamptz not null default now(),
      request_count bigint not null default 0,
      last_request_at timestamptz
    )`);
  },
};

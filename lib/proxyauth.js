'use strict';
/**
 * 云枢 Key 的取用：
 *
 *   每个账号自己填一把 Key，加密存在本机账号表里。
 *   填了就只用自己的那把，不存在「管理员配一次全员共用」这种回退，
 *   也不再去平台或营销站网关上取。
 */
const { users } = require('./db');

/**
 * 解析当前请求该用哪把 Key。
 * @param {object|null} user 当前登录用户（req.user）
 * @param {string} explicit 调用方显式传进来的（一次性，不保存）
 * @returns {Promise<{key:string, source:'user'|'explicit'|''}>}
 */
async function resolveKey(user, explicit) {
  const once = String(explicit || '').trim();
  if (once) return { key: once, source: 'explicit' };

  if (user && user.id) {
    const own = users.getProxyKey(user.id);
    if (own) return { key: own, source: 'user' };
  }
  return { key: '', source: '' };
}

/** 有没有可用的 Key（界面据此决定按钮状态和提示文案） */
async function hasKey(user) {
  const r = await resolveKey(user, '');
  return r.key ? r.source : '';
}

module.exports = { resolveKey, hasKey };

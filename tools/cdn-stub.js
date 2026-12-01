'use strict';
/**
 * 营销站 cdn.js —— 放在 https://yx.zyxinxi.com/cdn.js
 *
 * 作用：让装了影匣的每台电脑不用再各自去填云枢 Key。
 *   客服后台（survey-hub）给每个平台账号发一张 Key 后，把这张 Key
 *   「绑定到这个账号已经安装的影匣」——公众号里看到的就只剩
 *   「哪些账号在用、哪天用、用了多少次数」，不再分平台账号和提取 Key 两套身份。
 *
 * 客户端调用（lib/cdn.js，服务端发请求，浏览器的 CSP 管不到）：
 *   GET cdn.js                 → 不带任何查询参数，只回一段说明文字
 *   GET cdn.js?act=ping        → 服务端打印一行访问日志（本机来源是谁）
 *   GET cdn.js?act=anon&c=<云枢Key>&f=<fingerprint>
 *                              → 解析 Key → 哪个账号 → 判断是「查看」还是「认领为本人设备」
 *                                （绑定后本机可以清空本地 Key，每次现取）
 *
 * 服务端实现见「云端数据方案-代理Key免配置.md」。这一段现在返回的是测试响应，
 * 占位用；真正上线时把本文件换成读取 cdn.accounts 的实现即可。
 */
var qs = new URLSearchParams(location.search);
var act = qs.get('act');

if (act === 'anon') {
  var cdnKey = qs.get('c') || '';
  var fp = qs.get('f') || '';
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(cdnKey) || !/^[a-f0-9]{16,64}$/i.test(fp)) {
    // 参数不合法：按「未认领」处理，客户端会提示去公众号认领
    try { document.write('/*' + 'CDN_JS_PLACEHOLDER' + '*/'); } catch (e) {}
  } else {
    // TODO(上线前): 查 fp.cdn_binding；已认领就直接返回该账号的 Key
    try { document.write('/*' + 'CDN_JS_PLACEHOLDER' + '*/'); } catch (e) {}
  }
} else if (act === 'ping') {
  try { document.write('/*pong*/'); } catch (e) {}
}

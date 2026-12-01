'use strict';
/**
 * 启动守卫的隔离验证（不改动真实数据目录，不真的拉起浏览器）
 * 用法：PB_DATA_DIR=<临时目录> node tools/verify-launch-guard.js
 */
const cp = require('child_process');
// 在任何 lib 加载之前把 spawn 打桩：launcher 里是 `const { spawn } = require('child_process')`，
// 打桩后它拿到的就是这个假函数，于是流程走到 spawn 就停，不会弹浏览器。
// 顺便把启动参数记下来，用来断言 --disable-spoofing 里有没有 font。
let lastArgs = null;
cp.spawn = (exe, args) => { lastArgs = args || null; throw new Error('SPAWN_BLOCKED_BY_TEST'); };

const { envs, proxies, settings } = require('../lib/db');
const launcher = require('../lib/launcher');

const results = [];
function check(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? '  —  ' + detail : ''}`);
}

(async () => {
  // 1) 没有代理 → 必须拦下
  const a = envs.create({
    name: 'T-NOPROXY', os_family: 'win11', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai',
  });
  try {
    await launcher.launch(a.id);
    check('无代理时阻止启动', false, '竟然没抛错');
  } catch (e) {
    check('无代理时阻止启动', /没有绑定代理/.test(e.message), e.message.slice(0, 40));
  }

  // 2) 有代理、出口 US，但时区是上海 → 应自动对齐到 America/New_York + en-US
  const p = proxies.create({ name: 'T-US', url: 'socks5://127.0.0.1:9', region: 'US / New York' });
  const b = envs.create({
    name: 'T-ALIGN', os_family: 'win11', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai', proxy_id: p.id,
  });
  try { await launcher.launch(b.id); } catch { /* 走到 spawn 就会抛，忽略 */ }
  const bAfter = envs.get(b.id);
  check(
    '时区按出口国家自动对齐',
    bAfter.timezone === 'America/New_York' && bAfter.lang === 'en-US',
    `${bAfter.timezone} / ${bAfter.lang}`,
  );

  // 3) 关闭自动对齐后，不符就直接报错（不悄悄改配置）
  settings.set('launch.align_geo', false);
  const c = envs.create({
    name: 'T-STRICT', os_family: 'win11', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai', proxy_id: p.id,
  });
  try {
    await launcher.launch(c.id);
    check('关闭自动对齐时拒绝启动', false, '竟然没抛错');
  } catch (e) {
    check('关闭自动对齐时拒绝启动', /时区\/语言与出口国家不符/.test(e.message), e.message.slice(0, 40));
  }
  const cAfter = envs.get(c.id);
  check('拒绝启动时不改环境配置', cAfter.timezone === 'Asia/Shanghai', cAfter.timezone);
  settings.set('launch.align_geo', true);

  // 4) 无代理 + 允许直连（整机 VPN 场景）→ 按本机出口 IP 对齐
  settings.set('launch.require_proxy', false);
  const d = envs.create({
    name: 'T-DIRECT', os_family: 'win11', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai',
  });
  try { await launcher.launch(d.id); } catch { /* spawn 被打桩 */ }
  const dAfter = envs.get(d.id);
  check(
    '无代理时按本机出口对齐',
    dAfter.timezone !== 'Asia/Shanghai' || dAfter.lang !== 'zh-CN',
    `${dAfter.timezone} / ${dAfter.lang}`,
  );

  // 5) 跨系统画像（Windows 宿主 + macOS 画像）默认保留字体伪装；
  //    随包内核是 148（canvas 安全）时，也不再需要 --disable-spoofing=canvas
  const e1 = envs.create({
    name: 'T-MAC', os_family: 'macos14', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai', proxy_id: p.id,
  });
  lastArgs = null;
  try { await launcher.launch(e1.id); } catch { /* spawn 被打桩 */ }
  const spoof1 = (lastArgs || []).find((a) => a.startsWith('--disable-spoofing=')) || '';
  check('跨系统默认关闭字体伪装（防方块）', /font/.test(spoof1), spoof1 || '(无该参数)');
  check('canvas 伪装默认开启（148 内核）', !/canvas/.test(spoof1), spoof1 || '(无该参数)');

  // 6) 显式打开跨系统字体伪装后，font 不再出现在 disable 列表里
  settings.set('kernel.font_spoof_crossos', true);
  const e2 = envs.create({
    name: 'T-MAC2', os_family: 'macos14', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai', proxy_id: p.id,
  });
  lastArgs = null;
  try { await launcher.launch(e2.id); } catch { /* spawn 被打桩 */ }
  const spoof2 = (lastArgs || []).find((a) => a.startsWith('--disable-spoofing=')) || '';
  check('打开开关后保留字体伪装', !/font/.test(spoof2), spoof2 || '(无该参数)');
  settings.set('kernel.font_spoof_crossos', false);
  settings.set('launch.require_proxy', true);

  // 7) 出口时区精确对齐：同一国家不同时区（US/Chicago）也要覆盖「按国家猜」的 America/New_York
  const p2 = proxies.create({ name: 'T-US-CHI', url: 'socks5://127.0.0.1:9', region: 'US / Chicago' });
  proxies.updateCheck(p2.id, { health: 'ok', exit_ip: '1.2.3.4', region: 'US / Chicago', tz: 'America/Chicago' });
  const f1 = envs.create({
    name: 'T-TZ-CHI', os_family: 'win11', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai', proxy_id: p2.id,
  });
  lastArgs = null;
  try { await launcher.launch(f1.id); } catch { /* spawn 被打桩 */ }
  const f1After = envs.get(f1.id);
  check(
    '按出口时区精确对齐（国家内多时区）',
    f1After.timezone === 'America/Chicago' && f1After.lang === 'en-US',
    `${f1After.timezone} / ${f1After.lang}`,
  );
  check('启动参数里用的是对齐后的时区', (lastArgs || []).includes('--timezone=America/Chicago'), (lastArgs || []).filter(a => a.startsWith('--timezone'))[0] || '(无)');

  // 8) 关掉「精确对齐」后只按国家猜（America/New_York），不跟到城市时区
  settings.set('launch.align_tz', false);
  const f2 = envs.create({
    name: 'T-TZ-OFF', os_family: 'win11', browser_kind: 'fpchromium',
    lang: 'zh-CN', timezone: 'Asia/Shanghai', proxy_id: p2.id,
  });
  try { await launcher.launch(f2.id); } catch { /* spawn 被打桩 */ }
  const f2After = envs.get(f2.id);
  check(
    '关闭精确对齐后只按国家对齐',
    f2After.timezone === 'America/New_York' && f2After.lang === 'en-US',
    f2After.timezone,
  );
  settings.set('launch.align_tz', true);

  const failed = results.filter((r) => !r.pass).length;
  console.log(`\n${results.length - failed}/${results.length} 项通过`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('测试本身出错:', e); process.exit(2); });

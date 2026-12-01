/**
 * 本地联测（不连真实服务）：验证 sync.js 的新标签同步逻辑
 *   - 主控开新标签（window.open 场景）→ 目标用「同一个地址」createTarget
 *   - 目标自己跳转不会被误当成主控指令往回拽
 * 用假的 CDP 对象模拟两个浏览器。
 */
'use strict';

const assert = require('assert');
const path = require('path');

/* ---------- 假 CDP ---------- */
class FakeCDP {
  constructor(name) {
    this.name = name;
    this.sent = [];
    this.handlers = new Map();
    this.targets = new Map();      // id -> {url}
    this.created = [];
    this.navigated = [];
  }
  on(ev, cb) {
    if (!this.handlers.has(ev)) this.handlers.set(ev, []);
    this.handlers.get(ev).push(cb);
    return () => {};
  }
  async connect() { return this; }
  close() { this.closed = true; }
  emit(ev, params, sid) {
    for (const cb of this.handlers.get(ev) || []) cb(params, sid);
  }
  async send(method, params = {}, sessionId) {
    this.sent.push({ method, params, sessionId });
    if (method === 'Target.getTargets') {
      return { targetInfos: [...this.targets].map(([id, t]) => ({ targetId: id, type: 'page', url: t.url })) };
    }
    if (method === 'Target.getTargetInfo') {
      const t = this.targets.get(params.targetId);
      return { targetInfo: { targetId: params.targetId, url: t ? t.url : '' } };
    }
    if (method === 'Target.createTarget') {
      this.created.push(params.url);
      const id = this.name + '-tab-' + (this.created.length);
      this.targets.set(id, { url: params.url });
      return { targetId: id };
    }
    if (method === 'Page.navigate') { this.navigated.push(params.url); return {}; }
    if (method === 'Runtime.evaluate') {
      if (/outerHeight/.test(params.expression)) return { result: { value: 87 } };
      if (/innerWidth/.test(params.expression)) return { result: { value: 1280, height: 720 } };
      return { result: { value: '' } };
    }
    if (method === 'Target.attachToTarget') return { sessionId: this.attachSession || ('sess-' + this.name) };
    return {};
  }
}

/* ---------- 替身：把 sync.js 的依赖换成假的 ---------- */
const fakeLauncher = { running: new Map(), listRunning: () => [] };
const Module = require('module');
const origLoad = Module._load;

// 假 CDP：用「类」的形式替换，sync.js 里 new CDP(url) 就会拿到对应的假浏览器
const FAKES = new Map();
class FakeCDPClass {
  constructor(url) {
    const f = FAKES.get(url);
    if (!f) throw new Error('没有为 ' + url + ' 准备假浏览器');
    return f;
  }
}

Module._load = function (request, parent, isMain) {
  if (request === './launcher') return fakeLauncher;
  if (request === './db') return { DATA_DIR: path.join(require('os').tmpdir(), 'pb-sync-fake') };
  if (request === './cdp') return { CDP: FakeCDPClass, evaluate: async () => undefined };
  return origLoad.apply(this, arguments);
};

const sync = require(path.join(__dirname, '..', 'lib', 'sync.js'));

(async () => {
  // 两个环境的假浏览器
  const master = new FakeCDP('master');
  const target = new FakeCDP('target');
  master.targets.set('mtab', { url: 'https://demo.test/home' });
  target.targets.set('ttab', { url: 'https://demo.test/home' });
  master.sessionFor = (ws) => (ws === 'ws://master' ? 'sess-master' : 'sess-target');
  FAKES.set('ws://master', master);
  FAKES.set('ws://target', target);

  fakeLauncher.running.set('envA', { wsUrl: 'ws://master', child: { pid: 0 } });
  fakeLauncher.running.set('envB', { wsUrl: 'ws://target', child: { pid: 0 } });

  // attachToTarget 返回的 sessionId 要固定，便于区分主控/目标的事件
  master.attachSession = 'sess-master';
  target.attachSession = 'sess-target';

  await sync.start({ master: 'envA', targets: ['envB'] });
  console.log('✓ 同步已开启，目标数 =', sync.status().targets.length);

  // 1) 主控新开一个标签（window.open / target=_blank）
  const newTabUrl = 'https://demo.test/landing?from=click';
  master.targets.set('mtab2', { url: '' });              // 刚创建时 URL 是空的
  master.emit('Target.targetCreated', { targetInfo: { targetId: 'mtab2', type: 'page', url: '' } });
  await new Promise((r) => setTimeout(r, 50));
  master.targets.get('mtab2').url = newTabUrl;            // 然后开始导航
  await new Promise((r) => setTimeout(r, 900));           // 等 waitRealUrl 轮询到

  console.log('目标窗口 createTarget 调用：', JSON.stringify(target.created));
  assert.strictEqual(target.created.length, 1, '目标应该只开一个新标签');
  assert.strictEqual(target.created[0], newTabUrl, '目标必须直接开同一个地址（不能是 about:blank）');
  assert.ok(!target.created.some((u) => !u || u === 'about:blank'), '不能出现空白页');
  console.log('✓ 目标窗口开到了同一地址，没有空白页');

  // 2) 目标自己跳转（比如它那边的点击先到），不能触发主控反向指令
  const before = master.navigated.length;
  target.emit('Page.frameNavigated', { frame: { url: 'https://demo.test/other', parentId: null } }, 'sess-target');
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(master.navigated.length, before, '目标跳转不应反向带动主控');
  console.log('✓ 目标跳转不会被误当同步指令');

  // 3) 主控跳转 → 目标跟着跳
  master.emit('Page.frameNavigated', { frame: { url: 'https://demo.test/detail', parentId: null } }, 'sess-master');
  await new Promise((r) => setTimeout(r, 100));
  console.log('目标 navigate：', JSON.stringify(target.navigated));
  assert.ok(target.navigated.includes('https://demo.test/detail'), '主控跳转要带动目标');
  console.log('✓ 主控跳转正确带动目标');

  await sync.stop();
  console.log('\nSYNC TEST PASS');
  process.exit(0);
})().catch((e) => {
  console.error('SYNC TEST FAIL:', e.message);
  process.exit(1);
});

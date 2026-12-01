/**
 * 同步输入逻辑测试（不连真实浏览器）
 * 场景：主控在输入框里输入一段文字 → 点别处 → 目标窗口同一个输入框应该拿到同样的值；
 *      期间不应该逐字往目标窗口狂发 keyDown。
 */
'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');
const origLoad = Module._load;

const FAKES = new Map();
class FakeCDPClass {
  constructor(url) {
    const f = FAKES.get(url);
    if (!f) throw new Error('没有为 ' + url + ' 准备假浏览器');
    return f;
  }
}

const fakeLauncher = { running: new Map(), listRunning: () => [] };
Module._load = function (request) {
  if (request === './launcher') return fakeLauncher;
  if (request === './db') return { DATA_DIR: path.join(require('os').tmpdir(), 'pb-sync-fake2') };
  if (request === './cdp') return { CDP: FakeCDPClass, evaluate: async () => undefined };
  return origLoad.apply(this, arguments);
};

class FakeCDP {
  constructor(name) { this.name = name; this.handlers = new Map(); this.evals = []; this.keys = 0; this.mice = []; this.attachSession = 'sess-' + name; }
  on(ev, cb) { if (!this.handlers.has(ev)) this.handlers.set(ev, []); this.handlers.get(ev).push(cb); return () => {}; }
  emit(ev, params, sid) { for (const cb of this.handlers.get(ev) || []) cb(params, sid); }
  async connect() { return this; }
  close() {}
  async send(method, params = {}) {
    if (method === 'Target.getTargets') return { targetInfos: [{ targetId: 't1', type: 'page', url: 'https://demo.test/form' }] };
    if (method === 'Target.attachToTarget') return { sessionId: this.attachSession };
    if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: params.targetId, url: 'https://demo.test/form' } };
    if (method === 'Target.createTarget') return { targetId: 'new' };
    if (method === 'Runtime.evaluate') {
      const e = params.expression || '';
      if (/innerWidth/.test(e)) return { result: { value: 1280 } };
      if (/outerHeight/.test(e)) return { result: { value: 87 } };
      if (/getBoundingClientRect/.test(e)) return { result: { value: JSON.stringify({ x: 400, y: 300 }) } };
      if (/el\.value|setter\.call/.test(e)) { this.evals.push({ type: 'fill', expr: e }); return { result: { value: 'OK' } }; }
      this.evals.push({ type: 'other', expr: e });
      return { result: { value: 'OK' } };
    }
    if (method === 'Input.dispatchKeyEvent') { this.keys++; return {}; }
    if (method === 'Input.dispatchMouseEvent') { this.mice.push(params); return {}; }
    return {};
  }
}

const sync = require(path.join(__dirname, '..', 'lib', 'sync.js'));

(async () => {
  const master = new FakeCDP('master');
  const target = new FakeCDP('target');
  FAKES.set('ws://master', master);
  FAKES.set('ws://target', target);
  fakeLauncher.running.set('envA', { wsUrl: 'ws://master', child: { pid: 0 } });
  fakeLauncher.running.set('envB', { wsUrl: 'ws://target', child: { pid: 0 } });

  await sync.start({ master: 'envA', targets: ['envB'] });
  console.log('✓ 同步已开启');

  const cli = true;
  const elInfo = { p: 'body:0>form:0>label:0>input:0', id: 'user', name: 'user', attrs: { placeholder: '用户名', type: 'text' } };

  // 主控：点击输入框
  master.emit('Runtime.bindingCalled', {
    name: '__pbSync', payload: JSON.stringify({ t: 'm', a: 'down', x: 100, y: 200, b: 0, c: 1, el: elInfo }),
  }, master.attachSession);
  await new Promise((r) => setTimeout(r, 200));

  // 主控：一段完整输入（放到 oninput 事件里）
  master.emit('Runtime.bindingCalled', {
    name: '__pbSync', payload: JSON.stringify({ t: 'i', v: 'hello_sync_123', reason: 'click', el: elInfo }),
  }, master.attachSession);
  await new Promise((r) => setTimeout(r, 250));

  const fills = target.evals.filter((x) => x.type === 'fill');
  console.log('目标窗口收到 fill 调用数：', fills.length, '| 逐字 keyDown 次数：', target.keys);
  assert.ok(fills.length >= 1, '目标应该收到 fill');
  assert.ok(fills.some((f) => f.expr.includes('hello_sync_123')), 'fill 的内容必须是要同步的那段文字');
  assert.strictEqual(target.keys, 0, '输入框里打字不应该逐字发给目标（会抢焦点/丢字）');
  console.log('✓ 整段输入直接写入目标控件，没有逐字 keyDown');

  // 主控非输入框里的按键仍然实时同步
  master.emit('Runtime.bindingCalled', {
    name: '__pbSync', payload: JSON.stringify({ t: 'k', a: 'down', key: 'ArrowDown', code: 'ArrowDown', kc: 40 }),
  }, master.attachSession);
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(target.keys, 1, '非输入框按键要照常同步');
  console.log('✓ 非输入框按键仍实时同步');

  // 元素定位：点击应按目标里元素的位置（400,300），而不是主控坐标（100,200）
  const press = target.mice.find((m) => m.type === 'mousePressed');
  if (press) {
    assert.strictEqual(press.x, 400);
    assert.strictEqual(press.y, 300);
    console.log('✓ 点击按元素定位落到目标控件（400,300），不再死搬主控坐标');
  }

  await sync.stop();
  console.log('\nSYNC INPUT TEST PASS');
  process.exit(0);
})().catch((e) => {
  console.error('SYNC INPUT TEST FAIL:', e.message);
  process.exit(1);
});

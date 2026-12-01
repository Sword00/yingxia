'use strict';
/**
 * 极简 CDP 客户端（Node 内置 WebSocket，零依赖）
 * 只做三件事：发命令、收结果、订阅事件（支持 flatten 的 sessionId）
 */
class CDP {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.closed = false;
  }

  connect(timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) { done = true; try { this.ws.close(); } catch {} reject(new Error('CDP 连接超时')); }
      }, timeoutMs);

      this.ws = new WebSocket(this.url);
      this.ws.addEventListener('open', () => {
        if (done) return;
        done = true; clearTimeout(timer); resolve(this);
      });
      this.ws.addEventListener('error', () => {
        if (done) return;
        done = true; clearTimeout(timer); reject(new Error('CDP 连接失败：' + this.url));
      });
      this.ws.addEventListener('message', (ev) => this._onMessage(ev.data));
      this.ws.addEventListener('close', () => {
        this.closed = true;
        for (const p of this.pending.values()) p.reject(new Error('CDP 连接已断开'));
        this.pending.clear();
        this._emit('close', {});
      });
    });
  }

  send(method, params = {}, sessionId, timeoutMs = 15000) {
    if (this.closed) return Promise.reject(new Error('CDP 连接已断开'));
    const id = ++this.id;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.ws.send(JSON.stringify(msg)); } catch (e) {
        this.pending.delete(id); reject(e); return;
      }
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP 超时：' + method));
        }
      }, timeoutMs);
    });
  }

  _onMessage(raw) {
    let m;
    try { m = JSON.parse(typeof raw === 'string' ? raw : raw.toString()); } catch { return; }
    if (m.id && this.pending.has(m.id)) {
      const p = this.pending.get(m.id);
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(m.error.message || 'CDP 错误'));
      else p.resolve(m.result);
      return;
    }
    if (m.method) this._emit(m.method, m.params, m.sessionId);
  }

  on(event, cb) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(cb);
    return () => {
      const arr = this.handlers.get(event) || [];
      const i = arr.indexOf(cb);
      if (i >= 0) arr.splice(i, 1);
    };
  }

  _emit(event, params, sessionId) {
    for (const cb of this.handlers.get(event) || []) {
      try { cb(params, sessionId); } catch { /* 事件回调不影响主流程 */ }
    }
  }

  close() {
    this.closed = true;
    try { this.ws.close(); } catch {}
  }
}

/** 在页面里执行一段表达式并取回结果 */
async function evaluate(cdp, sessionId, expression) {
  const r = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true,
  }, sessionId);
  if (r.exceptionDetails) {
    throw new Error(r.exceptionDetails.text || '页面执行出错');
  }
  return r.result ? r.result.value : undefined;
}

module.exports = { CDP, evaluate };

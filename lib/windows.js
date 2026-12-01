'use strict';
/**
 * 窗口排列：把所有运行中的环境窗口按网格铺开
 * 通过 CDP 的 Browser.setWindowBounds 实现，不依赖 Win32 句柄
 */
const { execFileSync } = require('child_process');
const { CDP } = require('./cdp');
const launcher = require('./launcher');

let cache = { at: 0, w: 0, h: 0 };

/** 取主屏分辨率（缓存 60 秒） */
function screenSize() {
  if (cache.w && Date.now() - cache.at < 60000) return cache;
  try {
    const out = execFileSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        'Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea; "$($b.Width)x$($b.Height)"'],
      { encoding: 'utf8', windowsHide: true, timeout: 10000 }
    ).trim();
    const [w, h] = out.split('x').map(Number);
    if (w > 0 && h > 0) cache = { at: Date.now(), w, h };
  } catch { /* 取不到就用兜底值 */ }
  if (!cache.w) cache = { at: Date.now(), w: 1920, h: 1080 };
  return cache;
}

async function windowOf(wsUrl) {
  const cdp = new CDP(wsUrl);
  await cdp.connect(5000);
  const { targetInfos = [] } = await cdp.send('Target.getTargets');
  const page = targetInfos.find((t) => t.type === 'page');
  if (!page) { cdp.close(); throw new Error('没有可用的页面'); }
  const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: page.targetId });
  return { cdp, windowId };
}

/**
 * 排列窗口
 * @param {object} opt { columns, gap }
 */
async function tile(opt = {}) {
  const ids = [...launcher.running.keys()];
  if (!ids.length) throw new Error('没有正在运行的环境');

  const { w: sw, h: sh } = screenSize();
  const n = ids.length;
  const cols = Math.max(1, Math.min(Number(opt.columns) || Math.ceil(Math.sqrt(n)), n));
  const rows = Math.ceil(n / cols);
  const gap = Number(opt.gap) >= 0 ? Number(opt.gap) : 6;

  const cw = Math.floor((sw - gap * (cols + 1)) / cols);
  const ch = Math.floor((sh - gap * (rows + 1)) / rows);

  const results = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const r = Math.floor(i / cols);
    const c = i % cols;
    const left = gap + c * (cw + gap);
    const top = gap + r * (ch + gap);
    let cdp = null;
    try {
      const s = launcher.running.get(id);
      const w = await windowOf(s.wsUrl);
      cdp = w.cdp;
      // 先恢复正常状态，再定位（最大化/最小化时直接设 bounds 无效）
      await cdp.send('Browser.setWindowBounds', { windowId: w.windowId, bounds: { windowState: 'normal' } })
        .catch(() => {});
      await cdp.send('Browser.setWindowBounds', {
        windowId: w.windowId,
        bounds: { left, top, width: cw, height: ch },
      });
      results.push({ env_id: id, ok: true, left, top, width: cw, height: ch });
    } catch (e) {
      results.push({ env_id: id, ok: false, error: e.message });
    } finally {
      try { cdp && cdp.close(); } catch {}
    }
  }

  return { screen: { width: sw, height: sh }, cols, rows, cell: { width: cw, height: ch }, results };
}

module.exports = { tile, screenSize };

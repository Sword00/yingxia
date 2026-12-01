'use strict';
/**
 * 极简 ZIP 写入器（零依赖，只用 node:zlib）
 *
 * 为什么自己写：
 *   - Windows 自带的 tar.exe(bsdtar) 会把中文文件名按 ANSI 代码页写进 zip，
 *     解压出来就是乱码（实测「使用说明.txt」变成 ʹ��˵��.txt）；
 *   - PowerShell 的 Compress-Archive 名字是对的，但 400MB 要跑好几分钟，
 *     而且要先复制一份暂存目录（多占 500MB 磁盘）。
 *   自己写可以：UTF-8 文件名 + 逐文件压缩 + 想排除什么就排除什么，不用暂存。
 *
 * 用法：
 *   const { createZip } = require('./zip');
 *   await createZip(outPath, [{ name: 'a/b.txt', abs: 'C:\\...\\b.txt' }], { level: 6 });
 *
 * 说明：单文件/总大小都限制在 4GB 以内（不走 ZIP64），够本项目的包用。
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

/* ---------------- CRC32 ---------------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0;
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------------- 时间：DOS 格式 ---------------- */
function dosTime(d) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() / 2) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

/* ---------------- 头部拼装 ---------------- */
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_END = 0x06054b50;
const FLAG_UTF8 = 0x0800; // bit 11：文件名是 UTF-8

function localHeader({ nameBuf, crc, csize, usize, time, date, method }) {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(SIG_LOCAL, 0);
  h.writeUInt16LE(20, 4);            // version needed
  h.writeUInt16LE(FLAG_UTF8, 6);
  h.writeUInt16LE(method, 8);
  h.writeUInt16LE(time, 10);
  h.writeUInt16LE(date, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(csize, 18);
  h.writeUInt32LE(usize, 22);
  h.writeUInt16LE(nameBuf.length, 26);
  h.writeUInt16LE(0, 28);            // extra len
  return Buffer.concat([h, nameBuf]);
}

function centralHeader(e) {
  const h = Buffer.alloc(46);
  h.writeUInt32LE(SIG_CENTRAL, 0);
  h.writeUInt16LE(0x031e, 4);        // made by：Unix + 3.0（解压时保留权限位，但不影响 Windows）
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(FLAG_UTF8, 8);
  h.writeUInt16LE(e.method, 10);
  h.writeUInt16LE(e.time, 12);
  h.writeUInt16LE(e.date, 14);
  h.writeUInt32LE(e.crc, 16);
  h.writeUInt32LE(e.csize, 20);
  h.writeUInt32LE(e.usize, 24);
  h.writeUInt16LE(e.nameBuf.length, 28);
  h.writeUInt16LE(0, 30);            // extra
  h.writeUInt16LE(0, 32);            // comment
  h.writeUInt16LE(0, 34);            // disk
  h.writeUInt16LE(0, 36);            // internal attrs
  h.writeUInt32LE(e.isDir ? 0x10 : 0, 38); // external attrs
  h.writeUInt32LE(e.offset, 42);
  return Buffer.concat([h, e.nameBuf]);
}

/* ---------------- 主函数 ---------------- */
/**
 * @param {string} outPath       输出 zip 路径（已存在会被覆盖）
 * @param {Array<{name:string, abs?:string, dir?:boolean}>} files
 *        name 是 zip 内的路径（用 / 分隔，可含中文）；dir:true 表示目录条目
 * @param {{level?:number, onProgress?:Function}} [opts]
 */
async function createZip(outPath, files, opts = {}) {
  const level = Number.isInteger(opts.level) ? opts.level : 6;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

  // 目录条目：从文件名反推，避免某些解压工具对空目录处理不一致
  const seen = new Set();
  const entries = [];
  const pushDir = (dir) => {
    const d = dir.replace(/\/+$/, '');
    if (!d || seen.has(d + '/')) return;
    seen.add(d + '/');
    entries.push({ name: d + '/', isDir: true });
  };
  for (const f of files) {
    const norm = f.name.replace(/\\/g, '/');
    if (f.dir) { pushDir(norm); continue; }
    const parts = norm.split('/');
    for (let i = 1; i < parts.length; i++) pushDir(parts.slice(0, i).join('/'));
    entries.push({ name: norm, abs: f.abs, isDir: false });
  }

  const fd = fs.openSync(outPath, 'w');
  const central = [];
  let offset = 0;
  let doneBytes = 0;
  let doneFiles = 0;
  const totalBytes = entries.reduce((s, e) => {
    if (e.isDir) return s;
    try { return s + fs.statSync(e.abs).size; } catch { return s; }
  }, 0);

  try {
    for (const e of entries) {
      const nameBuf = Buffer.from(e.name, 'utf8');
      const now = new Date();

      if (e.isDir) {
        const { time, date } = dosTime(now);
        const head = localHeader({ nameBuf, crc: 0, csize: 0, usize: 0, time, date, method: 0 });
        fs.writeSync(fd, head);
        central.push({ nameBuf, method: 0, time, date, crc: 0, csize: 0, usize: 0, offset, isDir: true });
        offset += head.length;
        continue;
      }

      let buf;
      let stat;
      try {
        stat = fs.statSync(e.abs);
        buf = fs.readFileSync(e.abs);
      } catch (err) {
        throw new Error(`读不到文件：${e.abs}（${err.message}）`);
      }
      if (buf.length >= 0xffffffff) throw new Error(`单文件超过 4GB，本写入器不支持：${e.abs}`);

      // 已经压缩过的格式再 deflate 一遍纯属浪费 CPU，直接存储
      const method = /\.(png|jpe?g|gif|webp|zip|7z|gz|xz|br|mp4|mp3|woff2?|crx)$/i.test(e.name) ? 0 : 8;
      const body = method === 8
        ? zlib.deflateRawSync(buf, { level })
        : buf;
      const crc = crc32(buf);
      const { time, date } = dosTime(stat.mtime || now);

      const head = localHeader({ nameBuf, crc, csize: body.length, usize: buf.length, time, date, method });
      fs.writeSync(fd, head);
      fs.writeSync(fd, body);
      central.push({
        nameBuf, method, time, date, crc,
        csize: body.length, usize: buf.length, offset, isDir: false,
      });
      offset += head.length + body.length;

      doneBytes += buf.length;
      doneFiles++;
      if (onProgress && (doneFiles % 10 === 0 || doneBytes === totalBytes)) {
        onProgress({ doneFiles, totalFiles: entries.filter((x) => !x.isDir).length, doneBytes, totalBytes });
      }
    }

    const cdStart = offset;
    for (const e of central) {
      const h = centralHeader(e);
      fs.writeSync(fd, h);
      offset += h.length;
    }
    const cdSize = offset - cdStart;

    const end = Buffer.alloc(22);
    end.writeUInt32LE(SIG_END, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(cdSize, 12);
    end.writeUInt32LE(cdStart, 16);
    end.writeUInt16LE(0, 20);
    fs.writeSync(fd, end);
    offset += end.length;
  } finally {
    fs.closeSync(fd);
  }

  return {
    files: central.filter((c) => !c.isDir).length,
    dirs: central.filter((c) => c.isDir).length,
    bytes: offset,
  };
}

module.exports = { createZip, crc32 };

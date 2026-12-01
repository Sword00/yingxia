'use strict';
/**
 * 极简 zip 读取器（零依赖，只用 node:zlib）
 *
 * 为什么要自己写：Node 没有内置解压，而装插件这一步只处理 zip/CRX，
 * 引入第三方库就破坏了这个项目「零 npm 依赖」的前提。
 *
 * 支持：stored(0) / deflate(8) 两种方法，够 Chrome 扩展包用。
 * 不支持 ZIP64（扩展包不会超过 4GB）。
 */
const zlib = require('zlib');

const SIG_EOCD = 0x06054b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

function findEOCD(buf) {
  // EOCD 固定 22 字节 + 最长 65535 字节注释
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/**
 * @param {Buffer} buf
 * @returns {Array<{name:string, data:Buffer, size:number}>}
 */
function readZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('文件太小，不是 zip');
  const eocd = findEOCD(buf);
  if (eocd < 0) throw new Error('不是有效的 zip（找不到中央目录）');

  const count = buf.readUInt16LE(eocd + 10);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (count === 0 || cdOff === 0 || cdOff >= buf.length) throw new Error('zip 中央目录异常');

  const out = [];
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) break;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const nameBuf = buf.subarray(p + 46, p + 46 + nameLen);
    // bit 11 置位表示 UTF-8，否则按 latin1 读（Chrome 的 CRX 都是 UTF-8）
    const name = nameBuf.toString(flags & 0x0800 ? 'utf8' : 'latin1');
    p += 46 + nameLen + extraLen + commentLen;

    if (!name || name.endsWith('/')) continue; // 目录条目
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== SIG_LOCAL) continue;

    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = buf.subarray(start, start + csize);

    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(raw); } catch { continue; }
    } else continue; // 其它压缩方法（bzip2/lzma）用不到，跳过

    out.push({ name, data, size: usize });
  }
  if (!out.length) throw new Error('zip 里没有可用的文件');
  return out;
}

/** CRX3（Chrome 扩展包）→ 纯 zip */
function crxToZip(buf) {
  if (buf.length > 16 && buf.readUInt32LE(0) === 0x34327243 /* "Cr24" */) {
    const ver = buf.readUInt32LE(4);
    if (ver === 2) {
      const pubKeyLen = buf.readUInt32LE(8);
      const sigLen = buf.readUInt32LE(12);
      return buf.subarray(16 + pubKeyLen + sigLen);
    }
    const headerLen = buf.readUInt32LE(8);
    return buf.subarray(12 + headerLen);
  }
  return buf;
}

/**
 * 把 zip 条目安全地落到 root 下：
 * 拒绝绝对路径、盘符、`..`，统一用 `/` 分隔。
 */
function safeJoin(root, name) {
  const norm = String(name).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm || norm.includes('\0')) return null;
  if (/^[a-zA-Z]:/.test(norm)) return null;
  const parts = norm.split('/');
  if (parts.some((s) => s === '..' || s === '')) return null;
  const abs = require('path').join(root, ...parts);
  const rel = require('path').relative(root, abs);
  if (rel.startsWith('..') || require('path').isAbsolute(rel)) return null;
  return abs;
}

module.exports = { readZip, crxToZip, safeJoin };

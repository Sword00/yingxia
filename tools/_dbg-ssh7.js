'use strict';
/* 关键对比：在 publish-update.js 的「模块环境」里调用 ssh，和独立进程调用，有什么不同
 * 重点看 cwd / env 差异
 */
const { spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const HOST = 'root@8.210.126.54';
const askpass = path.join(os.tmpdir(), `pb_askpass_dbg7_${process.pid}.cmd`);
fs.writeFileSync(askpass, `@echo off\r\necho ${process.env.PB_SSH_PASS || ''}\r\n`, 'ascii');
const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'localhost:0' };
const OPTS = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'ConnectTimeout=20', '-o', 'NumberOfPasswordPrompts=1',
  '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'];

console.log('cwd =', process.cwd());
console.log('SSH_ASKPASS =', env.SSH_ASKPASS, '存在=', fs.existsSync(env.SSH_ASKPASS));
console.log('SSH_ASKPASS_REQUIRE =', env.SSH_ASKPASS_REQUIRE);

function trySsh(label, extra = {}) {
  const t = Date.now();
  const r = spawnSync('ssh', [...OPTS, HOST, 'echo hi-probe'], {
    env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...extra,
  });
  console.log(`${label.padEnd(20)} ${((Date.now() - t) / 1000).toFixed(1)}s status=${r.status} ${r.error ? r.error.code : ''} out=${JSON.stringify((r.stdout || '').trim())} err=${JSON.stringify((r.stderr || '').trim().slice(0, 100))}`);
}

trySsh('默认');
trySsh('cwd=项目目录', { cwd: 'C:\\Users\\Z\\Desktop\\项目\\指纹浏览器' });
trySsh('去掉 SSH_ASKPASS', { env: { ...env, SSH_ASKPASS: '', SSH_ASKPASS_REQUIRE: '', DISPLAY: '' } });

fs.unlinkSync(askpass);

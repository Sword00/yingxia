'use strict';
/* 直接调用 publish-update.js 里的真实函数路径：模拟 pushManifest，打印每一步耗时 */
const { spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const HOST = 'root@8.210.126.54';
const DIR = '/www/wwwroot/fp-updates/fp';
const askpass = path.join(os.tmpdir(), `pb_askpass_dbg5_${process.pid}.cmd`);
fs.writeFileSync(askpass, `@echo off\r\necho ${process.env.PB_SSH_PASS || ''}\r\n`, 'ascii');
// 关键：模拟脚本里 sshEnv() 返回的环境（含 askpass）
const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'localhost:0' };
const OPTS = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'ConnectTimeout=20', '-o', 'NumberOfPasswordPrompts=1',
  '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'];

const local = path.join(os.tmpdir(), 'latest-probe.json');
fs.writeFileSync(local, JSON.stringify({ version: 'probe', note: 'x'.repeat(300) }, null, 2));

console.log('OPTS =', OPTS.join(' '));
console.log('local =', local);

// 步骤 1：scp
let t = Date.now();
let r = spawnSync('scp', [...OPTS, local, `${HOST}:${DIR}/latest.json.tmp`], {
  env, encoding: 'utf8', windowsHide: true, timeout: 45000, stdio: ['ignore', 'pipe', 'pipe'],
});
console.log(`scp: ${((Date.now() - t) / 1000).toFixed(1)}s status=${r.status} err=${JSON.stringify((r.stderr || '').trim().slice(0, 80))}`);

// 步骤 2：ssh mv + stat
t = Date.now();
r = spawnSync('ssh', [...OPTS, HOST,
  `mv -f ${DIR}/latest.json.tmp ${DIR}/latest.json.probe && chmod 644 ${DIR}/latest.json.probe && stat -c %s ${DIR}/latest.json.probe`], {
  env, encoding: 'utf8', windowsHide: true, timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'],
});
console.log(`ssh mv: ${((Date.now() - t) / 1000).toFixed(1)}s status=${r.status} ${r.error ? r.error.code : ''} out=${JSON.stringify((r.stdout || '').trim())} err=${JSON.stringify((r.stderr || '').trim().slice(0, 120))}`);

// 清理
spawnSync('ssh', [...OPTS, HOST, `rm -f ${DIR}/latest.json.probe ${DIR}/latest.json.tmp`], { env, encoding: 'utf8', timeout: 20000, stdio: 'ignore' });
fs.unlinkSync(askpass);

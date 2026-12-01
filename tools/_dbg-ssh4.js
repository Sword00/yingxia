'use strict';
/* 复现：scp 上传之后紧接着执行 ssh，是否会被连接复用卡住
 * 分别测试：scp 后立刻 ssh / scp 后等 1s 再 ssh / ControlMaster=no 强制新连接
 */
const { spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const HOST = 'root@8.210.126.54';
const DIR = '/www/wwwroot/fp-updates/fp';
const askpass = path.join(os.tmpdir(), `pb_askpass_dbg4_${process.pid}.cmd`);
fs.writeFileSync(askpass, `@echo off\r\necho ${process.env.PB_SSH_PASS || ''}\r\n`, 'ascii');
const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'localhost:0' };
const BASE = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'ConnectTimeout=20', '-o', 'NumberOfPasswordPrompts=1'];

const local = path.join(os.tmpdir(), 'probe_upload.json');
fs.writeFileSync(local, JSON.stringify({ v: 'probe', n: Math.random() }));

function timed(label, fn) {
  const t = Date.now();
  const r = fn();
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  console.log(`${label.padEnd(36)} ${secs}s status=${r.status} ${r.error ? r.error.code : ''} out=${JSON.stringify((r.stdout || '').trim().slice(0, 40))}`);
}

function scp(dst) {
  return spawnSync('scp', [...BASE, local, `${HOST}:${dst}`], { env, encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
}

const OPTS_NEW = [...BASE, '-o', 'ControlMaster=no', '-o', 'ControlPersist=no'];

console.log('--- A) scp 后立刻 ssh（和脚本一致，默认连接复用）---');
scp(`${DIR}/pA.json.tmp`);
timed('ssh mv+stat', () => spawnSync('ssh', [...BASE, HOST,
  `mv -f ${DIR}/pA.json.tmp ${DIR}/pA.json && stat -c %s ${DIR}/pA.json`],
  { env, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }));

console.log('--- B) scp 后等 1.5s 再 ssh ---');
scp(`${DIR}/pB.json.tmp`);
spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},1500)'], { stdio: 'inherit' });
timed('ssh mv+stat（等 1.5s）', () => spawnSync('ssh', [...BASE, HOST,
  `mv -f ${DIR}/pB.json.tmp ${DIR}/pB.json && stat -c %s ${DIR}/pB.json`],
  { env, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }));

console.log('--- C) 关闭连接复用（ControlMaster=no）---');
scp(`${DIR}/pC.json.tmp`);
timed('ssh mv+stat（ControlMaster=no）', () => spawnSync('ssh', [...OPTS_NEW, HOST,
  `mv -f ${DIR}/pC.json.tmp ${DIR}/pC.json && stat -c %s ${DIR}/pC.json`],
  { env, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }));

console.log('--- D) 用 python 代替 head/stat 读长度 ---');
scp(`${DIR}/pD.json.tmp`);
timed('ssh mv + python 读长度', () => spawnSync('ssh', [...BASE, HOST,
  `mv -f ${DIR}/pD.json.tmp ${DIR}/pD.json && python3 -c "import os;print(os.path.getsize('${DIR}/pD.json'))"`],
  { env, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] }));

spawnSync('ssh', [...BASE, HOST, `rm -f ${DIR}/p?.json`], { env, encoding: 'utf8', timeout: 20000, stdio: 'ignore' });
fs.unlinkSync(askpass);

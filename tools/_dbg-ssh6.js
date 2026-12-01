'use strict';
/* 逐步逼近：在同一个 node 进程里，先跑 gh，再跑 ssh，看是否受影响 */
const { spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const HOST = 'root@8.210.126.54';
const DIR = '/www/wwwroot/fp-updates/fp';
const askpass = path.join(os.tmpdir(), `pb_askpass_dbg6_${process.pid}.cmd`);
fs.writeFileSync(askpass, `@echo off\r\necho ${process.env.PB_SSH_PASS || ''}\r\n`, 'ascii');
const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'localhost:0' };
const OPTS = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'ConnectTimeout=20', '-o', 'NumberOfPasswordPrompts=1',
  '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'];

const CMD = `mv -f ${DIR}/latest.json.tmp ${DIR}/latest.json && chmod 644 ${DIR}/latest.json && stat -c %s ${DIR}/latest.json`;

function sshNow(label, timeoutMs = 30000) {
  const t = Date.now();
  const r = spawnSync('ssh', [...OPTS, HOST, CMD], { env, encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(`${label.padEnd(26)} ${((Date.now() - t) / 1000).toFixed(1)}s status=${r.status} ${r.error ? r.error.code : ''} out=${JSON.stringify((r.stdout || '').trim())} err=${JSON.stringify((r.stderr || '').trim().slice(0, 80))}`);
}

// 先准备 .tmp
spawnSync('ssh', [...OPTS, HOST, `echo '{"v":"probe"}' > ${DIR}/latest.json.tmp`], { env, encoding: 'utf8', timeout: 20000, stdio: 'ignore' });

sshNow('1. 干净环境');

// 跑一次 gh（和脚本一样）
const g = spawnSync('gh', ['release', 'view', 'v0.9.25', '--repo', 'Sword00/yingxia', '--json', 'assets', '--jq', '.assets[].name'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
console.log('gh 输出:', JSON.stringify((g.stdout || '').trim().slice(0, 60)), 'status=', g.status);

spawnSync('ssh', [...OPTS, HOST, `echo '{"v":"probe2"}' > ${DIR}/latest.json.tmp`], { env, encoding: 'utf8', timeout: 20000, stdio: 'ignore' });
sshNow('2. gh 之后');

// 再跑一次 gh api（脚本里后面要用）
spawnSync('gh', ['api', 'repos/Sword00/yingxia/contents/latest.json', '--jq', '.sha'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

spawnSync('ssh', [...OPTS, HOST, `echo '{"v":"probe3"}' > ${DIR}/latest.json.tmp`], { env, encoding: 'utf8', timeout: 20000, stdio: 'ignore' });
sshNow('3. gh api 之后');

fs.unlinkSync(askpass);

'use strict';
/* 精确定位：为什么 `mv ... && chmod ... && stat ...` 在 publish-update.js 里每次都超时，
 * 而单独跑却正常。差异点：sshEnv()(askpass) + stdio 管道 + 同样的参数。
 */
const { spawnSync } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

const HOST = 'root@8.210.126.54';
const DIR = '/www/wwwroot/fp-updates/fp';
const askpass = path.join(os.tmpdir(), `pb_askpass_dbg3_${process.pid}.cmd`);
fs.writeFileSync(askpass, `@echo off\r\necho ${process.env.PB_SSH_PASS || ''}\r\n`, 'ascii');
const env = { ...process.env, SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: 'localhost:0' };
const OPTS = ['-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=NUL',
  '-o', 'ConnectTimeout=20', '-o', 'NumberOfPasswordPrompts=1',
  '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=3'];

function run(label, cmd, stdio, timeout) {
  const t = Date.now();
  const r = spawnSync('ssh', [...OPTS, HOST, cmd], { env, encoding: 'utf8', timeout, stdio });
  const secs = ((Date.now() - t) / 1000).toFixed(1);
  console.log(`${label.padEnd(30)} ${secs}s status=${r.status} ${r.error ? r.error.code : ''} out=${JSON.stringify((r.stdout || '').trim().slice(0, 50))}`);
  return r;
}

// 准备一个 .tmp
spawnSync('ssh', [...OPTS, HOST, `echo '{"t":1}' > ${DIR}/probe.json.tmp`], { env, encoding: 'utf8', timeout: 20000 });

console.log('--- 1) 管道 stdio（和脚本一致）---');
run('mv && chmod && stat（30s）', `mv -f ${DIR}/probe.json.tmp ${DIR}/probe.json && chmod 644 ${DIR}/probe.json && stat -c %s ${DIR}/probe.json`, ['ignore', 'pipe', 'pipe'], 30000);

console.log('--- 2) inherit stdio（看是否和管道有关）---');
spawnSync('ssh', [...OPTS, HOST, `echo '{"t":2}' > ${DIR}/probe2.json.tmp`], { env, encoding: 'utf8', timeout: 20000 });
run('mv && chmod && stat（inherit）', `mv -f ${DIR}/probe2.json.tmp ${DIR}/probe2.json && chmod 644 ${DIR}/probe2.json && stat -c %s ${DIR}/probe2.json`, 'inherit', 30000);

console.log('--- 3) 加 </dev/null，看是不是 stdin 问题 ---');
spawnSync('ssh', [...OPTS, HOST, `echo '{"t":3}' > ${DIR}/probe3.json.tmp`], { env, encoding: 'utf8', timeout: 20000 });
run('mv && chmod && stat（-n）', `mv -f ${DIR}/probe3.json.tmp ${DIR}/probe3.json && chmod 644 ${DIR}/probe3.json && stat -c %s ${DIR}/probe3.json`, ['ignore', 'pipe', 'pipe'], 30000);

spawnSync('ssh', [...OPTS, HOST, `rm -f ${DIR}/probe*.json`], { env, encoding: 'utf8', timeout: 20000 });
fs.unlinkSync(askpass);

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runHostChecks } from '../lib/selfcheck-host.mjs';

const MB = 1024 * 1024;
const GB = 1024 * MB;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-host-'));
}

/** 构造一个可控的 runHostChecks 环境：磁盘/日志/state/心跳全部可指定 */
function env(overrides = {}) {
  return {
    dataDir: overrides.dataDir,
    configPath: overrides.configPath,
    stateDir: overrides.stateDir,
    listen: overrides.listen ?? '127.0.0.1:8799',
    heartbeatFile: overrides.heartbeatFile ?? '',
    deps: {
      statfs: overrides.statfs || (() => ({ bsize: 4096, blocks: 15 * 256 * 1024, bavail: 14 * 256 * 1024 })),
      logSize: overrides.logSize || (() => ({ bytes: 0, files: 0 })),
      sizeOf: overrides.sizeOf || (() => ({ bytes: 0, truncated: false })),
      pidAlive: overrides.pidAlive || (() => true),
      now: overrides.now || (() => 1_800_000_000_000),
    },
  };
}

async function run(opts) {
  const list = await runHostChecks(opts);
  return Object.fromEntries(list.map((c) => [c.id, c]));
}

function baseEnv() {
  const dir = tmpDir();
  return { dir, stateDir: path.join(dir, 'state'), configPath: path.join(dir, 'config.json') };
}

test('host.disk: 57GB 不报警；1GB 或低于 5% → warn/major；低于 512MB → fail/blocker', async () => {
  const { dir, stateDir, configPath } = baseEnv();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const big = { statfs: () => ({ bsize: 4096, blocks: 20_000_000, bavail: 14_000_000 }) }; // ~57GB
    const a = await run(env({ dataDir: dir, stateDir, configPath, ...big }));
    assert.equal(a['host.disk'].status, 'ok');

    const low = { statfs: () => ({ bsize: 4096, blocks: 8 * 256 * 1024, bavail: 1 * 256 * 1024 }) }; // 1GB
    const b = await run(env({ dataDir: dir, stateDir, configPath, ...low }));
    assert.equal(b['host.disk'].status, 'warn');
    assert.equal(b['host.disk'].severity, 'major');

    const tiny = { statfs: () => ({ bsize: 4096, blocks: 4 * 256 * 1024, bavail: 100 * 1024 }) }; // 400MB
    const c = await run(env({ dataDir: dir, stateDir, configPath, ...tiny }));
    assert.equal(c['host.disk'].status, 'fail');
    assert.equal(c['host.disk'].severity, 'blocker');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host.disk: 剩余比例低于 5% 即使空间不小也报警', async () => {
  const { dir, stateDir, configPath } = baseEnv();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const r = await run(env({
      dataDir: dir, stateDir, configPath,
      statfs: () => ({ bsize: 4096, blocks: 1000 * 1024, bavail: 150 * 1024 }), // ~600MB / 4GB ≈ 3.7% → 比例低但 >512MB
    }));
    assert.equal(r['host.disk'].status, 'warn');
    assert.equal(r['host.disk'].severity, 'major');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host.writable: state 目录写不了 → fail/major', async () => {
  const { dir, configPath } = baseEnv();
  try {
    // 把 stateDir 指向一个普通文件：mkdir/write 必然失败
    const fakeState = path.join(dir, 'not-a-dir');
    fs.writeFileSync(fakeState, 'x');
    const r = await run(env({ dataDir: dir, stateDir: fakeState, configPath }));
    assert.equal(r['host.writable'].status, 'fail');
    assert.equal(r['host.writable'].severity, 'major');
    assert.equal(r['host.writable'].code, 'host_not_writable');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host.logs: 50MB/200MB 两档 warn，只报告不清理', async () => {
  const { dir, stateDir, configPath } = baseEnv();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const a = await run(env({ dataDir: dir, stateDir, configPath, logSize: () => ({ bytes: 10 * MB, files: 2 }) }));
    assert.equal(a['host.logs'].status, 'ok');
    const b = await run(env({ dataDir: dir, stateDir, configPath, logSize: () => ({ bytes: 80 * MB, files: 3 }) }));
    assert.equal(b['host.logs'].status, 'warn');
    assert.equal(b['host.logs'].severity, 'minor');
    const c = await run(env({ dataDir: dir, stateDir, configPath, logSize: () => ({ bytes: 300 * MB, files: 9 }) }));
    assert.equal(c['host.logs'].status, 'warn');
    assert.equal(c['host.logs'].severity, 'major');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host.state: 619MB 只报 info；超过 4GB 才 warn/minor', async () => {
  const { dir, stateDir, configPath } = baseEnv();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const a = await run(env({ dataDir: dir, stateDir, configPath, sizeOf: () => ({ bytes: 619 * MB, truncated: false }) }));
    assert.equal(a['host.state'].status, 'ok');
    assert.match(a['host.state'].detail, /619MB/);
    const b = await run(env({ dataDir: dir, stateDir, configPath, sizeOf: () => ({ bytes: 5 * GB, truncated: true }) }));
    assert.equal(b['host.state'].status, 'warn');
    assert.equal(b['host.state'].severity, 'minor');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host.port: loopback 正常，非 loopback 报警', async () => {
  const { dir, stateDir, configPath } = baseEnv();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const a = await run(env({ dataDir: dir, stateDir, configPath, listen: '127.0.0.1:8799' }));
    assert.equal(a['host.port'].status, 'ok');
    const b = await run(env({ dataDir: dir, stateDir, configPath, listen: '0.0.0.0:8799' }));
    assert.equal(b['host.port'].status, 'warn');
    assert.equal(b['host.port'].severity, 'major');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('host.watchdog: 未配置/文件不存在 → skip；超时或 PID 不存在 → warn/major；正常 → ok', async () => {
  const { dir, stateDir, configPath } = baseEnv();
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    const noFile = path.join(dir, 'hb-missing.json');
    const a = await run(env({ dataDir: dir, stateDir, configPath, heartbeatFile: noFile }));
    assert.equal(a['host.watchdog'].status, 'skip');

    const hbFile = path.join(dir, 'hb.json');
    const now = 1_800_000_000_000;
    fs.writeFileSync(hbFile, JSON.stringify({ pid: 4321, at: now - 5_000 }));
    const ok = await run(env({ dataDir: dir, stateDir, configPath, heartbeatFile: hbFile, now: () => now, pidAlive: () => true }));
    assert.equal(ok['host.watchdog'].status, 'ok');

    fs.writeFileSync(hbFile, JSON.stringify({ pid: 4321, at: now - 200_000 }));
    const stale = await run(env({ dataDir: dir, stateDir, configPath, heartbeatFile: hbFile, now: () => now, pidAlive: () => true }));
    assert.equal(stale['host.watchdog'].status, 'warn');
    assert.equal(stale['host.watchdog'].severity, 'major');

    fs.writeFileSync(hbFile, JSON.stringify({ pid: 4321, at: now - 1_000 }));
    const dead = await run(env({ dataDir: dir, stateDir, configPath, heartbeatFile: hbFile, now: () => now, pidAlive: () => false }));
    assert.equal(dead['host.watchdog'].status, 'warn');
    assert.match(dead['host.watchdog'].detail, /4321/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('normalizeHealthPath 在 selfcheck.mjs 里：只接受 / 开头、<=100、无控制字符', async () => {
  const { normalizeHealthPath: nhp } = await import('../lib/selfcheck.mjs');
  assert.equal(nhp('/health'), '/health');
  assert.equal(nhp('/healthz'), '/healthz');
  assert.equal(nhp('health'), '');
  assert.equal(nhp('/' + 'a'.repeat(120)), '');
  assert.equal(nhp('/health\x00'), '');
  assert.equal(nhp(''), '');
});

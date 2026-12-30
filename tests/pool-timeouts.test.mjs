import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POOL = path.join(__dirname, '..', 'pool.mjs');
const POOL_PORT = 18798;

function startFakeUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function waitHealth(url, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try { const r = await fetch(url); if (r.ok) return resolve(); } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error('health timeout'));
      setTimeout(tick, 200);
    };
    tick();
  });
}

let poolProc, tmpDir, hanging, stalling;

before(async () => {
  // 1) 永远不回响应头的上游：验证 headersMs 超时 → 换下一个
  hanging = await startFakeUpstream(() => {});
  // 2) 回了响应头、吐一块就卡住的上游：验证 idleMs 空闲超时 → 主动结束
  stalling = await startFakeUpstream((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: first\n\n');
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-timeout-'));
  const cfg = {
    listen: `127.0.0.1:${POOL_PORT}`,
    poolApiKey: 'pool-local-key',
    defaultRoute: 'hang-route',
    timeouts: { headersMs: 300, idleMs: 250 },
    providers: {
      hang: { type: 'anthropic', baseUrl: `http://127.0.0.1:${hanging.port}`, apiKey: 'k', model: 'm' },
      stall: { type: 'anthropic', baseUrl: `http://127.0.0.1:${stalling.port}`, apiKey: 'k', model: 'm' },
    },
    routes: {
      'hang-route': { description: 't', chain: [{ provider: 'hang', model: 'm' }] },
      'stall-route': { description: 't', chain: [{ provider: 'stall', model: 'm' }] },
    },
  };
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  poolProc = spawn(process.execPath, [POOL], { env: { ...process.env, CREDIT_HUB_CONFIG: cfgPath, CREDIT_HUB_DATA: tmpDir }, stdio: 'ignore', windowsHide: true });
  await waitHealth(`http://127.0.0.1:${POOL_PORT}/health`);
});

after(() => {
  try { poolProc?.kill(); } catch {}
  for (const f of [hanging, stalling]) { try { f?.server.closeAllConnections?.(); f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const post = (route) => fetch(`http://127.0.0.1:${POOL_PORT}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
  body: JSON.stringify({ model: route, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
});

test('上游不回响应头：按 headersMs 超时并返回 502（不再永久挂起）', async () => {
  const t0 = Date.now();
  const r = await post('hang-route');
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.match(j.error.message, /headers timeout/);
  assert.ok(Date.now() - t0 < 5000, '应在超时后很快返回');

  const st = await (await fetch(`http://127.0.0.1:${POOL_PORT}/admin/status`, { headers: { 'x-api-key': 'pool-local-key' } })).json();
  const e = st.routes['hang-route'][0];
  assert.ok(e.cooldownUntil > Date.now(), '超时的 provider 进入冷却');
  assert.equal(e.skip, 'cooldown');
});

test('上游开流后卡住：按 idleMs 空闲超时收尾，并记入 /admin/metrics', async () => {
  const t0 = Date.now();
  const r = await post('stall-route');
  assert.equal(r.status, 200);
  const body = await r.text();
  assert.match(body, /data: first/);
  assert.ok(Date.now() - t0 < 5000, '应在空闲超时后很快结束');

  const m = await (await fetch(`http://127.0.0.1:${POOL_PORT}/admin/metrics`, { headers: { 'x-api-key': 'pool-local-key' } })).json();
  assert.equal(m.providers.stall.ok, 1);
  assert.ok(m.providers.stall.lastLatencyMs >= 0);
});
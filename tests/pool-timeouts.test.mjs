import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';

// 进程内集成测：用 createPoolApp 起一份独立运行态（不再 spawn 子进程），
// 用短 headersMs / idleMs 跑真实超时路径，运行态在进程内更易观察。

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

let app, baseUrl, tmpDir, hanging, stalling;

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
    listen: '127.0.0.1:0',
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
  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  for (const f of [hanging, stalling]) { try { f?.server.closeAllConnections?.(); f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const post = (route) => fetch(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
  body: JSON.stringify({ model: route, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
});
const adminGet = (p) => fetch(`${baseUrl}${p}`, { headers: { 'x-api-key': 'pool-local-key' } });

test('上游不回响应头：按 headersMs 超时并返回 502（不再永久挂起）', async () => {
  const t0 = Date.now();
  const r = await post('hang-route');
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.match(j.error.message, /headers timeout/);
  assert.ok(Date.now() - t0 < 5000, '应在超时后很快返回');

  const st = await (await adminGet('/admin/status')).json();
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

  const m = await (await adminGet('/admin/metrics')).json();
  assert.equal(m.providers.stall.ok, 1);
  assert.ok(m.providers.stall.lastLatencyMs >= 0);
});

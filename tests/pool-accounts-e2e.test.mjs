import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';

const KEY = 'pool-local-key';

function startFake(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let app, baseUrl, tmpDir, fakeA, fakeB;
let aMode = 'ok';
const aSeen = []; // x-doubao-account values seen by A

const post = (headers, content) => fetch(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': KEY, ...headers },
  body: JSON.stringify({ model: 'sticky-route', max_tokens: 16, messages: [{ role: 'user', content: content ?? 'hi' }] }),
});
const adminGet = (p) => fetch(`${baseUrl}${p}`, { headers: { 'x-api-key': KEY } });

before(async () => {
  fakeA = await startFake((req, res, body) => {
    aSeen.push(req.headers['x-doubao-account'] || '');
    if (aMode === 'fail') {
      res.writeHead(500, { 'content-type': 'application/json', 'x-doubao-account': 'acc-1' });
      res.end(JSON.stringify({ error: { message: 'account boom' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'x-doubao-account': 'acc-1' });
    res.end(JSON.stringify({ id: 'msg_a', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-a' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  fakeB = await startFake((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-b' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-acct-'));
  const cfg = {
    listen: '127.0.0.1:0',
    poolApiKey: KEY,
    defaultRoute: 'sticky-route',
    providers: {
      fake_a: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeA.port}`, apiKey: 'k1', model: 'm' },
      fake_b: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeB.port}`, apiKey: 'k2', model: 'm' },
    },
    routes: {
      'sticky-route': { description: 't', chain: [{ provider: 'fake_a', model: 'm' }, { provider: 'fake_b', model: 'm' }] },
    },
  };
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  try { await new Promise((resolve) => app?.server.close(resolve)); } catch {}
  try { fakeA?.server.close(); } catch {}
  try { fakeB?.server.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('首次请求成功：记录粘性 + access 日志带 acct/est/ms', async () => {
  const r = await post({ 'x-session-id': 's1' });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_a');
  const m = await (await adminGet('/admin/metrics')).json();
  assert.ok(m.stickiness.size >= 1);
  assert.ok(m.providers.fake_a);
  // 让 accessLog flush 一下
  await new Promise((r) => setTimeout(r, 200));
  const log = fs.readFileSync(path.join(tmpDir, 'logs', 'pool-access.log'), 'utf8');
  assert.match(log, /200 sticky-route <- fake_a \(m\) acct=acc-1 est=\d+ ms=\d+/);
});

test('同会话第二次请求：把 acct=acc-1 作为 x-doubao-account 发给 fake_a', async () => {
  aSeen.length = 0;
  const r = await post({ 'x-session-id': 's1' });
  assert.equal(r.status, 200);
  assert.equal(aSeen.at(-1), 'acc-1');
});

test('不同会话：不发送偏好账号头', async () => {
  aSeen.length = 0;
  const r = await post({ 'x-session-id': 's2' });
  assert.equal(r.status, 200);
  assert.equal(aSeen.at(-1), '');
});

test('粘性：/admin/reset-cooldown 清空粘性表', async () => {
  const r = await fetch(`${baseUrl}/admin/reset-cooldown`, { method: 'POST', headers: { 'x-api-key': KEY } });
  assert.equal(r.status, 200);
  const m = await (await fetch(`${baseUrl}/admin/metrics`, { headers: { 'x-api-key': KEY } })).json();
  assert.equal(m.stickiness.size, 0);
});

test('账号级失败：只罚账号、不冷却 provider，切到 fake_b 并解除该会话账号绑定', async () => {
  aMode = 'fail';
  const r = await post({ 'x-session-id': 's1' });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_b');
  const m = await (await adminGet('/admin/metrics')).json();
  assert.ok(m.providers.fake_a.accountCooldowns['acc-1'] > Date.now());
  assert.equal(m.providers.fake_a.cooldownUntil, null);
  const st = await (await adminGet('/admin/status')).json();
  assert.equal(st.routes['sticky-route'][0].skip, null); // provider 仍可用
});

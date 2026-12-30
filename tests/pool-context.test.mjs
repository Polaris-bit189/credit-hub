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

let app, baseUrl, tmpDir, fakeLim, fakeOk, limCalls = 0;

before(async () => {
  fakeLim = await startFake((req, res) => {
    limCalls++;
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 100001 tokens > 100000 maximum' } }));
  });
  fakeOk = await startFake((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_ok', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-ctx-'));
  // 当前时间肯定不在其中的窗口（3 小时后的一分钟）：制造 outside_window 硬跳过
  const later = new Date(Date.now() + 3 * 3600 * 1000);
  const later2 = new Date(later.getTime() + 60 * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  const win = [`${pad(later.getHours())}:${pad(later.getMinutes())}`, `${pad(later2.getHours())}:${pad(later2.getMinutes())}`];
  const cfg = {
    listen: '127.0.0.1:0',
    poolApiKey: KEY,
    defaultRoute: 'ctx-route',
    providers: {
      fake_lim: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeLim.port}`, apiKey: 'k1', model: 'm' },
      fake_ok: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeOk.port}`, apiKey: 'k2', model: 'm' },
    },
    routes: {
      'ctx-route': { description: 't', chain: [{ provider: 'fake_lim', model: 'm' }, { provider: 'fake_ok', model: 'm' }] },
      'ctx-only': { description: 't', chain: [{ provider: 'fake_lim', model: 'm' }] },
      'ctx-mixed': { description: 't', chain: [{ provider: 'fake_lim', model: 'm', window: win }, { provider: 'fake_lim', model: 'm' }] },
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
  try { fakeLim?.server.close(); } catch {}
  try { fakeOk?.server.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const post = (route, content) => fetch(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': KEY },
  body: JSON.stringify({ model: route, max_tokens: 16, messages: [{ role: 'user', content: content ?? 'hi' }] }),
});
const adminGet = (p) => fetch(`${baseUrl}${p}`, { headers: { 'x-api-key': KEY } });

test('too_long 续试：链上第一个报上下文超长，继续试下一个 provider 拿到 200', async () => {
  const before = limCalls;
  const r = await post('ctx-route', 'hi');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_ok');
  assert.equal(limCalls, before + 1);
});

test('学到上限：metrics 记录 fake_lim 上限 100000；之后更大的请求直接跳过它', async () => {
  const m = await (await adminGet('/admin/metrics')).json();
  assert.equal(m.contextLimits.fake_lim.limit, 100000);
  const before = limCalls;
  const big = 'x'.repeat(500000); // 估算 ≈125000 tokens > 100000
  const r = await post('ctx-route', big);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_ok');
  assert.equal(limCalls, before, 'fake_lim 不应再被打到');
});

test('全链路 too_long → 400 且消息含 prompt is too long', async () => {
  const r = await post('ctx-only', 'hi');
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
});

test('全部 context_limited → 400 且不打上游', async () => {
  const before = limCalls;
  const r = await post('ctx-only', 'x'.repeat(500000));
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
  assert.equal(limCalls, before, '被 context_limited 跳过，不应打 fake_lim');
});

test('context_limited 混有其它硬跳过（窗口外）→ 仍回 400 而不是 502', async () => {
  const before = limCalls;
  const r = await post('ctx-mixed', 'x'.repeat(500000));
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
  assert.equal(limCalls, before, '两条都应被跳过，不应打 fake_lim');
});
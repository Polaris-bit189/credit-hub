import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';
import { isModelGroup, groupEntries, routeFromGroup } from '../lib/model-groups.mjs';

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

let app, baseUrl, tmpDir, cfgPath, fakeA, fakeB;

before(async () => {
  // A 返回 429，B 返回正常 JSON（model 是上游自己的模型名）
  fakeA = await startFakeUpstream((req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  });
  fakeB = await startFakeUpstream((req, res, body) => {
    const model = JSON.parse(body || '{}').model;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'from-b' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-modelgroups-'));
  cfgPath = path.join(tmpDir, 'config.json');
  const cfg = {
    listen: '127.0.0.1:0',
    poolApiKey: 'pool-local-key',
    defaultRoute: 'main',
    providers: {
      a: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeA.port}`, apiKey: 'ka', model: 'model-a' },
      b: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeB.port}`, apiKey: 'kb', model: 'model-b' },
    },
    routes: {
      main: { description: 'main', chain: [{ provider: 'a', model: 'model-a' }] },
    },
    // 逻辑模型组：同一逻辑模型的多个 provider 条目（同模型改道）
    modelGroups: {
      'deepseek-v4.1-flash': [
        { provider: 'a', model: 'model-a' },
        { provider: 'b', model: 'model-b' },
      ],
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  for (const f of [fakeA, fakeB]) { try { f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('model-groups: 纯函数 helper', () => {
  const cfg = { modelGroups: { g: [{ provider: 'a', model: 'm' }] } };
  assert.equal(isModelGroup(cfg, 'g'), true);
  assert.equal(isModelGroup(cfg, 'x'), false);
  assert.deepEqual(groupEntries(cfg, 'g'), [{ provider: 'a', model: 'm' }]);
  assert.deepEqual(groupEntries(cfg, 'x'), []);
  const r = routeFromGroup('g', groupEntries(cfg, 'g'));
  assert.equal(r.description, '模型组 g');
  assert.equal(r.chain.length, 1);
});

test('model-groups: 请求逻辑模型名 → a 429 → 自动改道 b，客户端看到的 model 仍是逻辑名', async () => {
  const r = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
    body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_b');
  assert.equal(j.model, 'deepseek-v4.1-flash', '客户端看到的 model 应是逻辑模型名，不是上游的 model-b');
});

test('model-groups: /v1/models 列出模型组 id', async () => {
  const r = await fetch(`${baseUrl}/v1/models`, { headers: { 'x-api-key': 'pool-local-key' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  const ids = j.data.map((d) => d.id);
  assert.ok(ids.includes('deepseek-v4.1-flash'));
  const entry = j.data.find((d) => d.id === 'deepseek-v4.1-flash');
  assert.equal(entry.owned_by, 'credit-hub-model-group');
});

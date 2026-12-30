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
const POOL_PORT = 18799;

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

let poolProc, tmpDir, fakeA, fakeB, fakeC, fakeD, fakeE, fakeF;

before(async () => {
  fakeA = await startFakeUpstream((req, res) => { res.writeHead(429, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'rate limited' } })); });
  fakeB = await startFakeUpstream((req, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-b' }], usage: { input_tokens: 1, output_tokens: 1 } })); });
  fakeC = await startFakeUpstream((req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: test' } })); });
  fakeD = await startFakeUpstream((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'boom' } })); });
  fakeE = await startFakeUpstream((req, res) => { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: 'boom' } })); });

  fakeF = await startFakeUpstream((req, res) => {
    if (req.method === 'GET' && req.url && req.url.endsWith('/v1/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-flash', display_name: 'DeepSeek Flash' }, { id: 'deepseek-v4' }] }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_f', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-f' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-test-'));
  const cfg = {
    listen: `127.0.0.1:${POOL_PORT}`,
    poolApiKey: 'pool-local-key',
    defaultRoute: 'test-route',
    providers: {
      fake_a: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeA.port}`, apiKey: 'k1', model: 'm' },
      fake_b: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeB.port}`, apiKey: 'k2', model: 'm' },
      fake_c: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeC.port}`, apiKey: 'k3', model: 'm' },
      fake_d: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeD.port}`, apiKey: 'k4', model: 'm' },
      fake_e: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeE.port}`, apiKey: 'k5', model: 'm' },
      apikey_1: { type: 'anthropic', baseUrl: '', apiKey: '', model: '', placeholder: true },
      apikey_2: { type: 'anthropic', baseUrl: '', apiKey: '', model: '', placeholder: true },
    },
    routes: {
      'test-route': { description: 't', chain: [{ provider: 'fake_a', model: 'm' }, { provider: 'fake_b', model: 'm' }] },
      'toolong-route': { description: 't', chain: [{ provider: 'fake_c', model: 'm' }] },
      'toolong-fallback-route': { description: 't', chain: [{ provider: 'fake_c', model: 'm' }, { provider: 'fake_b', model: 'm' }] },
      'down-route': { description: 't', chain: [{ provider: 'fake_d', model: 'm' }, { provider: 'fake_e', model: 'm' }] },
    },
  };
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  poolProc = spawn(process.execPath, [POOL], { env: { ...process.env, CREDIT_HUB_CONFIG: cfgPath, CREDIT_HUB_DATA: tmpDir }, stdio: 'ignore', windowsHide: true });
  await waitHealth(`http://127.0.0.1:${POOL_PORT}/health`);
});

after(() => {
  try { poolProc?.kill(); } catch {}
  for (const f of [fakeA, fakeB, fakeC, fakeD, fakeE, fakeF]) { try { f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const post = (route) => fetch(`http://127.0.0.1:${POOL_PORT}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
  body: JSON.stringify({ model: route, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
});
const adminGet = (p) => fetch(`http://127.0.0.1:${POOL_PORT}${p}`, { headers: { 'x-api-key': 'pool-local-key' } });
const adminPost = (p, body) => fetch(`http://127.0.0.1:${POOL_PORT}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' }, body: JSON.stringify(body) });

test('故障转移：A 429 → 冷却 → 走 B', async () => {
  const r1 = await post('test-route');
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.id, 'msg_b');
  const r2 = await post('test-route');
  assert.equal(r2.status, 200);
  const st = await (await adminGet('/admin/status')).json();
  const a = st.routes['test-route'].find((e) => e.provider === 'fake_a');
  assert.ok(a.cooldownUntil > Date.now());
});

test('管理面鉴权：/admin/* 与 /ui-data 不带 key 一律 401', async () => {
  for (const p of ['/admin/status', '/admin/metrics', '/admin/config', '/ui-data']) {
    const r = await fetch(`http://127.0.0.1:${POOL_PORT}${p}`);
    assert.equal(r.status, 401, `${p} 应要求 api key`);
  }
  const r2 = await fetch(`http://127.0.0.1:${POOL_PORT}/admin/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"provider":"fake_a","model":"x"}' });
  assert.equal(r2.status, 401);
  assert.equal((await adminGet('/admin/status')).status, 200);
  // /ui 页面不再把 poolApiKey 嵌入 HTML/JS（未鉴权的 GET /ui 不能泄露密钥），前端从 ?key= 读入并存 localStorage
  const html = await (await fetch(`http://127.0.0.1:${POOL_PORT}/ui`)).text();
  assert.equal(html.includes('pool-local-key'), false);
  assert.match(html, /\/ui\/app\.js/);
  const jsResp = await fetch(`http://127.0.0.1:${POOL_PORT}/ui/app.js`);
  assert.equal(jsResp.status, 200);
  const js = await jsResp.text();
  assert.equal(js.includes('pool-local-key'), false);
  assert.match(js, /URLSearchParams\(location\.search\)\.get\('key'\)/);
  const css = await fetch(`http://127.0.0.1:${POOL_PORT}/ui/styles.css`);
  assert.equal(css.status, 200);
});

test('上下文超长：400 透传且不冷却', async () => {
  const r = await post('toolong-route');
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
  const st = await (await adminGet('/admin/status')).json();
  const c = st.routes['toolong-route'].find((e) => e.provider === 'fake_c');
  assert.equal(c.cooldownUntil, null);
});

test('上下文超长：链上第一个装不下时继续试下一个 provider（换一家窗口更大）', async () => {
  const r = await post('toolong-fallback-route');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_b');
  const st = await (await adminGet('/admin/status')).json();
  const c = st.routes['toolong-fallback-route'].find((e) => e.provider === 'fake_c');
  assert.equal(c.cooldownUntil, null); // 超长不冷却
});

test('上下文超长：整条链都 too_long → 400 且含 prompt is too long', async () => {
  const cfg = { ...JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8')) };
  cfg.routes['toolong-all-route'] = { description: 't', chain: [{ provider: 'fake_c', model: 'm' }, { provider: 'fake_c', model: 'm' }] };
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
  // pool 每次请求都会重读配置（mtime 缓存），新增 route 后立即生效
  const r = await post('toolong-all-route');
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
});

test('上下文容量预过滤：估算超过所有 provider 的 maxContextTokens → 400（不打上游）', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
  cfg.routes['toolong-all-route'] = undefined;
  cfg.providers.fake_b.maxContextTokens = 10;
  cfg.routes['toobig-route'] = { description: 't', chain: [{ provider: 'fake_b', model: 'm' }] };
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
  const r = await fetch(`http://127.0.0.1:${POOL_PORT}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
    body: JSON.stringify({ model: 'toobig-route', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(4000) }] }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
  // 清理：不要影响后续用例
  delete cfg.providers.fake_b.maxContextTokens;
  delete cfg.routes['toobig-route'];
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
});

test('全挂：502', async () => {
  const r = await post('down-route');
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.match(j.error.message, /所有上游都不可用/);
});

test('兜底槽豁免：链尾配了 truncateOnOverflow 且估算超限 → 仍发链尾而不是 400', async () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(tmpDir, 'config.json'), 'utf8'));
  cfg.providers.fake_a.maxContextTokens = 10;
  cfg.providers.fake_b.truncateOnOverflow = true;
  cfg.routes['tail-fallback-route'] = { description: 't', chain: [{ provider: 'fake_a', model: 'm' }, { provider: 'fake_b', model: 'm' }] };
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
  const r = await fetch(`http://127.0.0.1:${POOL_PORT}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
    body: JSON.stringify({ model: 'tail-fallback-route', max_tokens: 16, messages: [{ role: 'user', content: 'x'.repeat(4000) }] }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_b');
  // 清理：不要影响后续用例
  delete cfg.providers.fake_a.maxContextTokens;
  delete cfg.providers.fake_b.truncateOnOverflow;
  delete cfg.routes['tail-fallback-route'];
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
});


test('占位兜底槽：拉模型 / 测试连通性 / 保存落盘 / 热加载后可用', async () => {
  const cfgPath = path.join(tmpDir, 'config.json');
  const cfgBefore = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfgBefore.providers.apikey_1.baseUrl, '');

  // a) 占位槽未填 key：save 报 400
  const rBad = await adminPost('/admin/apikey', { provider: 'apikey_1', action: 'save', baseUrl: '', apiKey: '', model: '' });
  assert.equal(rBad.status, 400);
  assert.match((await rBad.json()).error, /apiKey/);

  // b) 拉模型：用假上游的 /v1/models
  const rModels = await adminPost('/admin/apikey', {
    provider: 'apikey_1', action: 'models',
    baseUrl: `http://127.0.0.1:${fakeF.port}`, apiKey: 'sk-test',
  });
  const modelsJ = await rModels.json();
  assert.equal(modelsJ.ok, true);
  assert.deepEqual(modelsJ.models.map((m) => m.id), ['deepseek-flash', 'deepseek-v4']);

  // c) 测试连通性：假上游 200
  const rTest = await adminPost('/admin/apikey', {
    provider: 'apikey_1', action: 'test',
    baseUrl: `http://127.0.0.1:${fakeF.port}`, apiKey: 'sk-test', model: 'deepseek-flash',
  });
  const testJ = await rTest.json();
  assert.equal(testJ.ok, true);
  assert.equal(testJ.status, 200);

  // d) 保存：写进 config
  const rSave = await adminPost('/admin/apikey', {
    provider: 'apikey_1', action: 'save',
    baseUrl: `http://127.0.0.1:${fakeF.port}`, apiKey: 'sk-test-secret', model: 'deepseek-flash',
  });
  const saveJ = await rSave.json();
  assert.equal(saveJ.ok, true);
  assert.equal(saveJ.hasKey, true);
  assert.match(saveJ.keyMask, /sk-t.*t/);

  const cfgAfter = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.equal(cfgAfter.providers.apikey_1.apiKey, 'sk-test-secret');
  assert.equal(cfgAfter.providers.apikey_1.model, 'deepseek-flash');

  // e) 新增一条只含 apikey_1 的路由，验证热加载后 /v1/messages 能走通
  cfgAfter.routes['apikey-route'] = { description: 't', chain: [{ provider: 'apikey_1' }] };
  fs.writeFileSync(cfgPath, JSON.stringify(cfgAfter), 'utf8');

  const st = await adminGet('/admin/status');
  const stJ = await st.json();
  const entry = (stJ.routes['apikey-route'] || [])[0];
  assert.ok(entry, 'apikey-route 应出现在 status');
  assert.equal(entry.skip, null);
  assert.equal(entry.model, 'deepseek-flash');

  const rMsg = await post('apikey-route');
  assert.equal(rMsg.status, 200);
  assert.equal((await rMsg.json()).id, 'msg_f');
  // fakeF 的模型按 entry.model 下发
  // g) 测试失败场景：假上游 400 → ok:false
  const rFail = await adminPost('/admin/apikey', {
    provider: 'apikey_2', action: 'test',
    baseUrl: `http://127.0.0.1:${fakeC.port}`, apiKey: 'sk-test', model: 'm',
  });
  const failJ = await rFail.json();
  assert.equal(failJ.ok, false);
  assert.match(failJ.detail, /HTTP 400/);

  // 清理：还原 apikey_1、移除测试路由
  const cleanup = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cleanup.providers.apikey_1.baseUrl = '';
  cleanup.providers.apikey_1.apiKey = '';
  cleanup.providers.apikey_1.model = '';
  delete cleanup.routes['apikey-route'];
  fs.writeFileSync(cfgPath, JSON.stringify(cleanup), 'utf8');
});

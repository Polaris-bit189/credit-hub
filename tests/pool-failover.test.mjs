import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';

// 进程内集成测：直接用 createPoolApp 建一份独立运行态（不再 spawn 子进程）。
// 每个用例都是真实 HTTP 往返（app.server 监听随机端口），但运行态全在进程内，可注入/观察。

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

let app, baseUrl, tmpDir, cfgPath, fakeA, fakeB, fakeC, fakeD, fakeE, fakeF;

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
  cfgPath = path.join(tmpDir, 'config.json');
  const cfg = {
    listen: '127.0.0.1:0',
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
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  for (const f of [fakeA, fakeB, fakeC, fakeD, fakeE, fakeF]) { try { f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const post = (route) => fetch(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
  body: JSON.stringify({ model: route, max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
});
const adminGet = (p) => fetch(`${baseUrl}${p}`, { headers: { 'x-api-key': 'pool-local-key' } });
const adminPost = (p, body) => fetch(`${baseUrl}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' }, body: JSON.stringify(body) });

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
    const r = await fetch(`${baseUrl}${p}`);
    assert.equal(r.status, 401, `${p} 应要求 api key`);
  }
  const r2 = await fetch(`${baseUrl}/admin/model`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"provider":"fake_a","model":"x"}' });
  assert.equal(r2.status, 401);
  assert.equal((await adminGet('/admin/status')).status, 200);
  // /ui 页面不再把 poolApiKey 嵌入 HTML/JS（未鉴权的 GET /ui 不能泄露密钥），前端从 ?key= 读入并存 localStorage
  const html = await (await fetch(`${baseUrl}/ui`)).text();
  assert.equal(html.includes('pool-local-key'), false);
  assert.match(html, /\/ui\/app\.js/);
  const jsResp = await fetch(`${baseUrl}/ui/app.js`);
  assert.equal(jsResp.status, 200);
  const js = await jsResp.text();
  assert.equal(js.includes('pool-local-key'), false);
  assert.match(js, /URLSearchParams\(location\.search\)\.get\('key'\)/);
  const css = await fetch(`${baseUrl}/ui/styles.css`);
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
  const cfg = { ...JSON.parse(fs.readFileSync(cfgPath, 'utf8')) };
  cfg.routes['toolong-all-route'] = { description: 't', chain: [{ provider: 'fake_c', model: 'm' }, { provider: 'fake_c', model: 'm' }] };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  // pool 每次请求都会重读配置（mtime 缓存），新增 route 后立即生效
  const r = await post('toolong-all-route');
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /prompt is too long/);
});

test('上下文容量预过滤：估算超过所有 provider 的 maxContextTokens → 400（不打上游）', async () => {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.routes['toolong-all-route'] = undefined;
  cfg.providers.fake_b.maxContextTokens = 10;
  cfg.routes['toobig-route'] = { description: 't', chain: [{ provider: 'fake_b', model: 'm' }] };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  const r = await fetch(`${baseUrl}/v1/messages`, {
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
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
});

test('全挂：502', async () => {
  const r = await post('down-route');
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.match(j.error.message, /所有上游都不可用/);
});

test('兜底槽豁免：链尾配了 truncateOnOverflow 且估算超限 → 仍发链尾而不是 400', async () => {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.providers.fake_a.maxContextTokens = 10;
  cfg.providers.fake_b.truncateOnOverflow = true;
  cfg.routes['tail-fallback-route'] = { description: 't', chain: [{ provider: 'fake_a', model: 'm' }, { provider: 'fake_b', model: 'm' }] };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  const r = await fetch(`${baseUrl}/v1/messages`, {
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
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
});

test('占位兜底槽：拉模型 / 测试连通性 / 保存落盘 / 热加载后可用', async () => {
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

test('count_tokens: 复用 estimateRequestTokens 口径（计入 system / tools / tool_result，不再按原始 JSON 字数）', async () => {
  const payload = {
    model: 'test-route',
    system: 'x'.repeat(400),
    tools: [{ name: 'Bash', description: 'z'.repeat(400), input_schema: { type: 'object' } }],
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'y'.repeat(400) }] },
    ],
  };
  const r = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
    body: JSON.stringify(payload),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  // 与路由预判同一套：system + tools + tool_result 都要计入，明显大于只数原始 JSON 字符的旧口径
  assert.ok(j.input_tokens > 200, JSON.stringify(j));
  // 非法 JSON 回落按文本估算，不 500
  const r2 = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
    body: 'not-json',
  });
  assert.equal(r2.status, 200);
  assert.ok((await r2.json()).input_tokens >= 1);
});

test('换号上限：maxAccountSwitches 限制单次请求尝试的条目数（超过即停）', async () => {
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  // 造一条全失败链（fake_d/fake_e 都 500），maxAccountSwitches=1 → 只试第一个就停
  cfg.routes['switch-limit-route'] = { description: 't', chain: [{ provider: 'fake_d', model: 'm' }, { provider: 'fake_e', model: 'm' }] };
  cfg.maxAccountSwitches = 1;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  const r = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
    body: JSON.stringify({ model: 'switch-limit-route', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 502);
  // 清理
  delete cfg.routes['switch-limit-route'];
  delete cfg.maxAccountSwitches;
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
});

test('metrics：/admin/metrics 暴露 switches / rescued 计数', async () => {
  const m = await (await adminGet('/admin/metrics')).json();
  assert.equal(typeof m.switches, 'number');
  assert.equal(typeof m.rescued, 'number');
});

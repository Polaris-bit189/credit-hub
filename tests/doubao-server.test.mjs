import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(__dirname, '..', 'doubao-proxy', 'server.mjs');
const PORT = 18891;

let proc, tmpDir;

function waitHealth(url, timeoutMs = 15000) {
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

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-proxy-test-'));
  const cfgPath = path.join(tmpDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${PORT}`, apiKey: 'doubao-local-key', slots: 3 }), 'utf8');
  proc = spawn(process.execPath, [SERVER], {
    // 数据目录指向临时目录：不读真实登录态、不碰生产 cli-profiles（测试必须自洽、不依赖网络）
    env: { ...process.env, DOUBAO_PROXY_CONFIG: cfgPath, DOUBAO_PROXY_DATA: tmpDir, DOUBAO_ACP_ENABLED: '0' },
    stdio: 'ignore', windowsHide: true,
  });
  await waitHealth(`http://127.0.0.1:${PORT}/health`);
});

after(() => {
  try { proc?.kill(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('GET /health', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/health`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, slots: 3 });
});

test('POST /v1/messages/count_tokens 估算 > 1', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages/count_tokens`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: '你好世界' }] }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(j.input_tokens > 1);
});

test('POST /v1/messages 无 tools 走直连 Chat 通道（不返回 400）', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
  });
  // 直连 Chat 通道已恢复：无 tools 的请求不再被 400 拒绝（上游未登录/失败时返回 502）
  assert.notEqual(r.status, 400);
  assert.ok([200, 502].includes(r.status));
});

test('POST /v1/messages 错误 key → 401', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'wrong' },
    body: JSON.stringify({ model: 'x', messages: [] }),
  });
  assert.equal(r.status, 401);
});

test('GET /admin/accounts 返回数组；不带 key → 401', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/admin/accounts`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.ok(Array.isArray(j.accounts));
  const r401 = await fetch(`http://127.0.0.1:${PORT}/admin/accounts`);
  assert.equal(r401.status, 401);
});

test('GET /login/cli/status?slot=2', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/login/cli/status?slot=2`);
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.ok, true);
  assert.equal(j.slot, 2);
});

test('POST /v1/messages 参数校验：messages 为空 → 400 且 param=messages', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [] }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.type, 'error');
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.param, 'messages');
});

test('POST /v1/messages 非法图片数据 → 400', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.param, 'messages.0.content.0.type');
  assert.match(j.error.message, /图片/);
});

test('GET /admin/usage 需鉴权并返回汇总结构', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/admin/usage`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/admin/usage?days=7`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.days, 7);
  assert.equal(typeof j.total, 'number');
  assert.equal(typeof j.byModel, 'object');
  assert.equal(typeof j.byChannel, 'object');
  assert.equal(typeof j.byAccount, 'object');
});

test('GET /admin/models 需鉴权并返回目录快照', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/admin/models`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/admin/models`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(typeof j.count, 'number');
  assert.ok(Array.isArray(j.models));
  assert.equal(typeof j.generatedAt, 'string');
});

test('POST /v1/chat/completions 无 key → 401 OpenAI 错误形状', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 401);
  const j = await r.json();
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.code, 'invalid_api_key');
  assert.equal(j.type, undefined);
});

test('POST /v1/chat/completions 未知字段 → 400 且 param 指出字段', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }], bogus_field: 1 }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.code, 'unsupported_parameter');
  assert.equal(j.error.param, 'bogus_field');
});

test('POST /v1/chat/completions 合法请求走共享通道（隔离下 502 OpenAI 错误形状）', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }], stream: false }),
  });
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.equal(j.error.type, 'server_error');
  assert.equal(j.error.code, 'upstream_error');
  assert.equal(j.type, undefined);
  assert.equal(typeof j.error.message, 'string');
});

test('POST /v1/responses 无 key → 401 OpenAI 错误形状', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'x', input: 'hi' }),
  });
  assert.equal(r.status, 401);
  const j = await r.json();
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.code, 'invalid_api_key');
});

test('POST /v1/responses 未知字段 → 400 且 param 指出字段', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi', background: true }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error.code, 'unsupported_parameter');
  assert.equal(j.error.param, 'background');
});

test('POST /v1/responses 合法请求隔离下 → 502 OpenAI 错误形状', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi', store: false }),
  });
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.equal(j.error.type, 'server_error');
  assert.equal(j.error.code, 'upstream_error');
});

test('POST /v1/responses 非法图片数据 → 400', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }] }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.match(j.error.message, /图片/);
});

test('GET /v1/responses/{id} 未知 id → 404 response_not_found；无 key → 401', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/v1/responses/resp_missing`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses/resp_missing`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 404);
  const j = await r.json();
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.code, 'response_not_found');
});

test('DELETE /v1/responses/{id} 与 GET input_items 未知 id → 404', async () => {
  const rDel = await fetch(`http://127.0.0.1:${PORT}/v1/responses/resp_missing`, { method: 'DELETE', headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(rDel.status, 404);
  assert.equal((await rDel.json()).error.code, 'response_not_found');
  const rItems = await fetch(`http://127.0.0.1:${PORT}/v1/responses/resp_missing/input_items`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(rItems.status, 404);
  assert.equal((await rItems.json()).error.code, 'response_not_found');
});

test('POST /v1/responses previous_response_id 不存在 → 400 previous_response_not_found', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi', previous_response_id: 'resp_missing' }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.error.code, 'previous_response_not_found');
  assert.equal(j.error.param, 'previous_response_id');
});

test('POST /v1/responses include reasoning.encrypted_content 接受并走通道（隔离下 502）；非法 include → 400', async () => {
  const rOk = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi', store: false, include: ['reasoning.encrypted_content'] }),
  });
  assert.equal(rOk.status, 502);
  assert.equal((await rOk.json()).error.code, 'upstream_error');
  const rBad = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi', include: ['nope'] }),
  });
  assert.equal(rBad.status, 400);
  const j = await rBad.json();
  assert.equal(j.error.code, 'unsupported_parameter');
  assert.equal(j.error.param, 'include');
});

test('POST /v1/responses/compact 未知字段/坏 compaction → 400；合法请求隔离下 → 502 OpenAI 形状', async () => {
  const rField = await fetch(`http://127.0.0.1:${PORT}/v1/responses/compact`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi', bogus: true }),
  });
  assert.equal(rField.status, 400);
  assert.equal((await rField.json()).error.code, 'unsupported_parameter');
  const rBadToken = await fetch(`http://127.0.0.1:${PORT}/v1/responses/compact`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: [{ type: 'compaction', encrypted_content: 'bad' }] }),
  });
  assert.equal(rBadToken.status, 400);
  assert.equal((await rBadToken.json()).error.code, 'invalid_compaction');
  const rOk = await fetch(`http://127.0.0.1:${PORT}/v1/responses/compact`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: 'hi' }),
  });
  assert.equal(rOk.status, 502);
  const j = await rOk.json();
  assert.equal(j.error.type, 'server_error');
  assert.equal(j.error.code, 'upstream_error');
});

test('OpenAI 端点接受 Bearer 鉴权且错误仍为 OpenAI 形状', async () => {
  const rOk = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(rOk.status, 502);
  const rBad = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
    body: JSON.stringify({ model: 'x', input: 'hi' }),
  });
  assert.equal(rBad.status, 401);
  const j = await rBad.json();
  assert.equal(j.error.code, 'invalid_api_key');
  assert.equal(j.error.type, 'invalid_request_error');
});

test('GET /v1/models/{id} 需鉴权；auto 可查；未知 404 model_not_found', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/v1/models/auto`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/models/auto`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'auto');
  assert.equal(j.object, 'model');
  const r404 = await fetch(`http://127.0.0.1:${PORT}/v1/models/no-such-model`, { headers: { authorization: 'Bearer doubao-local-key' } });
  assert.equal(r404.status, 404);
  const j404 = await r404.json();
  assert.equal(j404.error.code, 'model_not_found');
  assert.equal(j404.error.type, 'invalid_request_error');
});

test('畸形 % 编码的 responses id → 400 OpenAI 错误形状（非 500）；无 key 仍 401', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/v1/responses/%E0%A4%A`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/responses/%E0%A4%A`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.type, undefined);
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.param, 'id');
  assert.equal(j.error.code, 'invalid_request');
  assert.equal(typeof j.error.message, 'string');
});

test('畸形 % 编码的 model id → 400 OpenAI 错误形状（非 500）；无 key 仍 401', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/v1/models/%E0%A4%A`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/models/%E0%A4%A`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.equal(j.type, undefined);
  assert.equal(j.error.type, 'invalid_request_error');
  assert.equal(j.error.param, 'model');
  assert.equal(j.error.code, 'invalid_request');
  assert.equal(typeof j.error.message, 'string');
});

test('POST /v1/messages 合法图片输入走直连 Chat（隔离未登录 → 502 而非 400）', async () => {
  const r = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' } }] }] }),
  });
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.equal(j.type, 'error');
  assert.equal(j.error.type, 'upstream_error');
});

test('POST /v1/chat/completions 与 /v1/responses 合法图片输入 → 502 而非 400', async () => {
  const chat = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }),
  });
  assert.equal(chat.status, 502);
  assert.equal((await chat.json()).error.type, 'server_error');
  const resp = await fetch(`http://127.0.0.1:${PORT}/v1/responses`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'x', input: [{ role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: 'https://example.com/a.png' }] }] }),
  });
  assert.equal(resp.status, 502);
  assert.equal((await resp.json()).error.type, 'server_error');
});

test('GET /admin/quota 无 key → 401；有 key → 200 槽位结构（隔离未登录不联网）', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/admin/quota`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/admin/quota`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(typeof j.generatedAt, 'string');
  assert.equal(j.slots.length, 3);
  for (const s of j.slots) {
    assert.equal(s.loggedIn, false);
    assert.equal(s.ok, false);
    assert.equal(s.code, 'not_logged_in');
    assert.deepEqual(s.windows, []);
  }
  const bad = await fetch(`http://127.0.0.1:${PORT}/admin/quota?slot=99`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(bad.status, 400);
});

test('POST /admin/checkin 无 key → 401；隔离下执行 checkin.mjs 快速返回 no_login；坏 JSON → 400', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/admin/checkin`, { method: 'POST' });
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/admin/checkin`, {
    method: 'POST', headers: { 'x-api-key': 'doubao-local-key', 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(typeof j.ok, 'boolean');
  assert.equal(typeof j.at, 'string');
  assert.equal(j.slots.length, 3);
  for (const s of j.slots) assert.equal(s.state, 'no_login');
  const bad = await fetch(`http://127.0.0.1:${PORT}/admin/checkin`, {
    method: 'POST', headers: { 'x-api-key': 'doubao-local-key', 'content-type': 'application/json' }, body: '{bad',
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).code, 'invalid_json');
});

test('GET /admin/benefits 默认未启用 → 404；无 key → 401', async () => {
  const r401 = await fetch(`http://127.0.0.1:${PORT}/admin/benefits`);
  assert.equal(r401.status, 401);
  const r = await fetch(`http://127.0.0.1:${PORT}/admin/benefits`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(r.status, 404);
});

test('GET /admin/quota 非法 slot 参数（0/abc/空串）→ 400 invalid slot；合法 slot 仅返回该槽', async () => {
  for (const q of ['slot=0', 'slot=abc', 'slot=']) {
    const r = await fetch(`http://127.0.0.1:${PORT}/admin/quota?${q}`, { headers: { 'x-api-key': 'doubao-local-key' } });
    assert.equal(r.status, 400, q);
    const j = await r.json();
    assert.deepEqual(j, { error: 'invalid slot' }, q);
  }
  const ok = await fetch(`http://127.0.0.1:${PORT}/admin/quota?slot=2`, { headers: { 'x-api-key': 'doubao-local-key' } });
  assert.equal(ok.status, 200);
  const jOk = await ok.json();
  assert.equal(jOk.slots.length, 1);
  assert.equal(jOk.slots[0].slot, 2);
});

test('带 tools 且未启用 ACP 时默认 fail-close 返回 503 acp_required', async () => {
  const tools = [{ name: 'Read', description: 'read file', input_schema: { type: 'object', properties: {} } }];
  const r1 = await fetch(`http://127.0.0.1:${PORT}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'doubao-local-key' },
    body: JSON.stringify({ model: 'person-deepseek-v4-1-flash-261017', messages: [{ role: 'user', content: 'hi' }], tools }),
  });
  assert.equal(r1.status, 503);
  const j1 = await r1.json();
  assert.equal(j1.error.code, 'acp_required');
  assert.match(j1.error.message, /allowDirectToolFallback/);

  const r2 = await fetch(`http://127.0.0.1:${PORT}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer doubao-local-key' },
    body: JSON.stringify({
      model: 'person-deepseek-v4-1-flash-261017',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'Read', description: 'read', parameters: { type: 'object', properties: {} } } }],
    }),
  });
  assert.equal(r2.status, 503);
  const j2 = await r2.json();
  assert.equal(j2.error.code, 'acp_required');
  assert.match(j2.error.message, /doubao CLI/);
});

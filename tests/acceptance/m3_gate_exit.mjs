// Gate-Cmd: node --test tests/acceptance/m3_gate_exit.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m3-exit-key';
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const DATA_URL = `data:image/png;base64,${PNG_B64}`;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer(config = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m3-exit-'));
  const port = await freePort();
  const cfgPath = path.join(dataDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${port}`, apiKey: API_KEY, slots: 1, chatTimeoutMs: 3000, ...config }), 'utf8');
  let stderr = '';
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DOUBAO_PROXY_CONFIG: cfgPath, DOUBAO_PROXY_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (d) => { stderr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  for (;;) {
    if (proc.exitCode !== null) { fs.rmSync(dataDir, { recursive: true, force: true }); throw new Error(`server exited: ${stderr}`); }
    try { const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch {}
    if (Date.now() - t0 > 15000) { try { proc.kill(); } catch {}; fs.rmSync(dataDir, { recursive: true, force: true }); throw new Error(`health timeout: ${stderr}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dataDir,
    stop: async () => {
      if (proc.exitCode === null) {
        try { proc.kill(); } catch {}
        await new Promise((resolve) => { const t = setTimeout(resolve, 3000); t.unref?.(); proc.once('exit', () => { clearTimeout(t); resolve(); }); });
      }
      try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

async function req(url, { timeout = 8000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function post(base, p, body, key = API_KEY) {
  return req(`${base}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: JSON.stringify(body),
  });
}

test('m3 exit: isolated server health, admin endpoints, chat auth and three-protocol image behavior', async () => {
  const srv = await startServer();
  try {
    const keyHeaders = { headers: { 'x-api-key': API_KEY } };

    const health = await req(`${srv.base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json?.ok, true);
    assert.equal(health.json?.slots, 1);

    // /admin/quota 鉴权 + 未登录槽分类
    assert.equal((await req(`${srv.base}/admin/quota`)).status, 401);
    const q = await req(`${srv.base}/admin/quota`, keyHeaders);
    assert.equal(q.status, 200);
    assert.ok(q.json?.generatedAt);
    assert.equal(q.json.slots.length, 1);
    assert.equal(q.json.slots[0].slot, 1);
    assert.equal(q.json.slots[0].loggedIn, false);
    assert.equal(q.json.slots[0].ok, false);
    assert.deepEqual(q.json.slots[0].windows, []);
    assert.equal(q.json.slots[0].code, 'not_logged_in');

    // /admin/checkin 鉴权 + 隔离 no_login
    assert.equal((await post(srv.base, '/admin/checkin', {}, null)).status, 401);
    const c = await post(srv.base, '/admin/checkin', {});
    assert.equal(c.status, 200);
    assert.equal(c.json?.ok, false);
    assert.ok(Array.isArray(c.json?.slots));
    assert.equal(c.json.slots.length, 1);
    assert.equal(c.json.slots[0].state, 'no_login');

    // /admin/benefits 默认关闭：auth 401 / 404
    assert.equal((await req(`${srv.base}/admin/benefits`)).status, 401);
    const b = await req(`${srv.base}/admin/benefits`, keyHeaders);
    assert.equal(b.status, 404);
    assert.deepEqual(b.json, { error: 'not found' });

    // OpenAI Chat 无 key 401 invalid_api_key
    const chatNoKey = await post(srv.base, '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }] }, null);
    assert.equal(chatNoKey.status, 401);
    assert.equal(chatNoKey.json?.type, undefined);
    assert.equal(chatNoKey.json?.error?.type, 'invalid_request_error');
    assert.equal(chatNoKey.json?.error?.code, 'invalid_api_key');
    assert.equal(chatNoKey.json?.error?.param, null);

    // 三协议合法图片走通道（隔离未登录非 400 → 502）
    const anthOk = await post(srv.base, '/v1/messages', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }] }] });
    assert.equal(anthOk.status, 502, `anthropic valid image status=${anthOk.status}`);
    const chatOk = await post(srv.base, '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] }] });
    assert.equal(chatOk.status, 502, `chat valid image status=${chatOk.status}`);
    const respOk = await post(srv.base, '/v1/responses', { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: DATA_URL }] }], store: false });
    assert.equal(respOk.status, 502, `responses valid image status=${respOk.status}`);

    // 三协议非法图片 400（param 正确、消息含「图片」）
    const anthBad = await post(srv.base, '/v1/messages', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] });
    assert.equal(anthBad.status, 400);
    assert.equal(anthBad.json?.error?.param, 'messages.0.content.0.type');
    assert.match(anthBad.json?.error?.message || '', /图片/);

    const chatBad = await post(srv.base, '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }] });
    assert.equal(chatBad.status, 400);
    assert.match(String(chatBad.json?.error?.param || ''), /image_url/);
    assert.match(chatBad.json?.error?.message || '', /图片/);

    const respBad = await post(srv.base, '/v1/responses', { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'ftp://x/i.png' }] }], store: false });
    assert.equal(respBad.status, 400);
    assert.match(String(respBad.json?.error?.param || ''), /image_url/);
    assert.match(respBad.json?.error?.message || '', /图片/);

    // ACP 通道明确拒绝图片
    const acp = await post(srv.base, '/v1/messages', {
      model: 'm',
      tools: [{ name: 'f', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }] }],
    });
    assert.equal(acp.status, 400);
    assert.equal(acp.json?.error?.code, 'images_not_supported');
    assert.match(acp.json?.error?.message || '', /图片/);
    assert.match(acp.json?.error?.message || '', /不支持/);
  } finally {
    await srv.stop();
  }
});

test('m3 exit: /admin/benefits returns 200 when benefits.enabled=true and records last quota/checkin', async () => {
  const srv = await startServer({ benefits: { enabled: true } });
  try {
    const keyHeaders = { headers: { 'x-api-key': API_KEY } };
    const initial = await req(`${srv.base}/admin/benefits`, keyHeaders);
    assert.equal(initial.status, 200);
    assert.equal(initial.json?.enabled, true);
    assert.equal(Object.prototype.hasOwnProperty.call(initial.json, 'quota'), true);
    assert.equal(Object.prototype.hasOwnProperty.call(initial.json, 'checkin'), true);
    assert.equal(initial.json.quota, null);
    assert.equal(initial.json.checkin, null);

    const q = await req(`${srv.base}/admin/quota`, keyHeaders);
    assert.equal(q.status, 200);
    const c = await post(srv.base, '/admin/checkin', {});
    assert.equal(c.status, 200);

    const after = await req(`${srv.base}/admin/benefits`, keyHeaders);
    assert.equal(after.status, 200);
    assert.equal(after.json?.enabled, true);
    assert.ok(after.json.quota && typeof after.json.quota === 'object', 'benefits exposes last quota response');
    assert.ok(after.json.checkin && typeof after.json.checkin === 'object', 'benefits exposes last checkin result');
  } finally {
    await srv.stop();
  }
});

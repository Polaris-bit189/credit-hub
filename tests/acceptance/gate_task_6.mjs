// Gate-Cmd: node --test tests/acceptance/gate_task_6.mjs
import { test, before, after } from 'node:test';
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
const API_KEY = 'oracle-task6-key';
const USAGE_KEYS = ['days', 'sinceDay', 'total', 'ok', 'errors', 'inputTokens', 'outputTokens', 'avgDurationMs', 'avgTtftMs', 'byDay', 'byChannel', 'byModel', 'byAccount'];
const LIMITS_DEFAULT = { perSlotConcurrency: 2, queueTimeoutMs: 120000, largeRequestBytes: 131072, largeRequestBudget: 6, largeRequestWindowMs: 120000 };

let tmpDir;
let srv;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function waitHealth(base, proc, getStderr, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (proc.exitCode !== null) return reject(new Error(`server exited early code=${proc.exitCode}\n${getStderr()}`));
      try {
        const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) return resolve();
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error(`health timeout\n${getStderr()}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function startServer({ dataDir, config = {} }) {
  const port = await freePort();
  const cfgPath = path.join(dataDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${port}`, apiKey: API_KEY, slots: 2, chatTimeoutMs: 5000, ...config }), 'utf8');
  let stderr = '';
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DOUBAO_PROXY_CONFIG: cfgPath, DOUBAO_PROXY_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (d) => { stderr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitHealth(base, proc, () => stderr);
  } catch (e) {
    try { proc.kill(); } catch {}
    throw e;
  }
  const stop = async () => {
    if (proc.exitCode !== null) return;
    try { proc.kill(); } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(resolve, 3000);
      t.unref?.();
      proc.once('exit', () => { clearTimeout(t); resolve(); });
    });
  };
  return { proc, base, stop };
}

async function req(url, { timeout = 6000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function mkTmp(prefix = 'doubao-gate-task6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

before(async () => {
  tmpDir = mkTmp();
  srv = await startServer({ dataDir: tmpDir, config: { limits: { ...LIMITS_DEFAULT } } });
});

after(async () => {
  if (srv) await srv.stop();
  if (tmpDir) rmDir(tmpDir);
});

function postMessages(body, key = API_KEY, timeout = 6000) {
  return req(`${srv.base}/v1/messages`, {
    method: 'POST',
    timeout,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: JSON.stringify(body),
  });
}

test('Task 6 endpoints: /admin/usage and /admin/models require authOk and return frozen shapes', async () => {
  for (const p of ['/admin/usage?days=7', '/admin/models', '/admin/models?refresh=1']) {
    const rNo = await req(`${srv.base}${p}`);
    assert.equal(rNo.status, 401, `${p} no key should be 401`);
    const rWrong = await req(`${srv.base}${p}`, { headers: { 'x-api-key': 'wrong-key' } });
    assert.equal(rWrong.status, 401, `${p} wrong key should be 401`);
  }

  const usage = await req(`${srv.base}/admin/usage?days=7`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(usage.status, 200);
  for (const k of USAGE_KEYS) assert.ok(Object.prototype.hasOwnProperty.call(usage.json, k), `usage missing ${k}`);
  assert.equal(usage.json.days, 7);
  assert.match(usage.json.sinceDay, /^\d{4}-\d{2}-\d{2}$/);
  for (const k of ['total', 'ok', 'errors', 'inputTokens', 'outputTokens']) {
    assert.equal(typeof usage.json[k], 'number', `usage.${k}`);
  }
  for (const k of ['avgDurationMs', 'avgTtftMs']) assert.equal(typeof usage.json[k], 'number', `usage.${k}`);
  for (const k of ['byDay', 'byChannel', 'byModel', 'byAccount']) {
    assert.equal(typeof usage.json[k], 'object', `usage.${k}`);
    assert.notEqual(usage.json[k], null);
  }

  const usageBearer = await req(`${srv.base}/admin/usage?days=1`, { headers: { authorization: `Bearer ${API_KEY}` } });
  assert.equal(usageBearer.status, 200);
  assert.equal(usageBearer.json.days, 1);

  const models = await req(`${srv.base}/admin/models`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(models.status, 200);
  assert.equal(typeof models.json.count, 'number');
  assert.ok(Array.isArray(models.json.models));
  assert.equal(models.json.count, models.json.models.length);
  const generatedAt = models.json.generatedAt;
  assert.ok(
    (typeof generatedAt === 'string' && !Number.isNaN(Date.parse(generatedAt)))
    || (typeof generatedAt === 'number' && Number.isFinite(generatedAt)),
    'generatedAt must be an ISO date string or timestamp',
  );
  assert.equal(models.text.includes('sessionid='), false);
});

test('Task 5->6 seam: /v1/models and /admin/models respond promptly from cached/unlogged slots without hanging', async () => {
  const t0 = Date.now();
  const v1 = await req(`${srv.base}/v1/models`, { timeout: 5000 });
  assert.equal(v1.status, 200);
  assert.equal(v1.json.object, 'list');
  assert.equal(v1.json.has_more, false);
  assert.ok(Array.isArray(v1.json.data));
  assert.ok(v1.json.data.length >= 1);
  const first = v1.json.data[0];
  for (const k of ['id', 'object', 'display_name', 'created', 'owned_by']) {
    assert.ok(Object.prototype.hasOwnProperty.call(first, k), `model missing ${k}`);
  }
  assert.equal(first.object, 'model');
  assert.equal(first.created, 0);
  assert.equal(first.owned_by, 'doubao');
  assert.ok(Date.now() - t0 < 4500, '/v1/models should not wait on external network');

  const t1 = Date.now();
  const admin = await req(`${srv.base}/admin/models?refresh=1`, {
    headers: { 'x-api-key': API_KEY },
    timeout: 5000,
  });
  assert.equal(admin.status, 200);
  assert.equal(admin.json.count, admin.json.models.length);
  assert.ok(Array.isArray(admin.json.models));
  assert.ok(Date.now() - t1 < 4500, '/admin/models should not wait on external network');
});

test('Task 3->6 seam: invalid /v1/messages requests return Anthropic-style 400 with error.param', async () => {
  const cases = [
    { label: 'empty messages', body: { model: 'x', messages: [] }, checkParam: (p) => p === 'messages' },
    {
      label: 'unknown block',
      body: { model: 'x', messages: [{ role: 'user', content: [{ type: 'mystery_block' }] }] },
      checkParam: (p) => typeof p === 'string' && p.startsWith('messages'),
    },
    {
      label: 'image block',
      body: {
        model: 'x',
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }],
      },
      checkParam: (p) => typeof p === 'string' && p.startsWith('messages'),
      messageRe: /图片/,
    },
  ];
  for (const c of cases) {
    const r = await postMessages(c.body);
    assert.equal(r.status, 400, `${c.label} status`);
    assert.match(String(r.headers.get('content-type') || ''), /json/i, `${c.label} content-type`);
    assert.equal(r.json?.type, 'error', `${c.label} body.type`);
    assert.equal(r.json?.error?.type, 'invalid_request_error', `${c.label} error.type`);
    assert.equal(typeof r.json?.error?.message, 'string', `${c.label} error.message`);
    assert.ok(r.json.error.message.length > 0, `${c.label} error.message non-empty`);
    assert.equal(typeof r.json?.error?.param, 'string', `${c.label} error.param string`);
    assert.ok(r.json.error.param.length > 0, `${c.label} error.param non-empty`);
    assert.ok(c.checkParam(r.json.error.param), `${c.label} error.param=${r.json.error.param}`);
    assert.equal(typeof r.json?.error?.code, 'string', `${c.label} error.code`);
    if (c.messageRe) assert.match(r.json.error.message, c.messageRe);
  }
});

test('Task 2->6 seam: a completed channel request writes a usage record readable via /admin/usage', async () => {
  const before = await req(`${srv.base}/admin/usage?days=7`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(before.status, 200);

  const r = await postMessages({ model: 'x', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(r.status, 502);
  assert.equal(r.json?.type, 'error');
  assert.equal(r.json?.error?.type, 'upstream_error');

  const usage = await req(`${srv.base}/admin/usage?days=7`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(usage.status, 200);
  assert.ok(usage.json.total >= 1, 'total increases after request');
  assert.ok(usage.json.errors >= 1, 'failed request counted as error');

  const usageDir = path.join(tmpDir, 'usage');
  assert.equal(fs.existsSync(usageDir), true);
  const files = fs.readdirSync(usageDir).filter((f) => /^doubao-usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  assert.ok(files.length >= 1, 'usage jsonl file exists');
  const records = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(usageDir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch {}
    }
  }
  const rec = records.find((x) => x.channel === 'chat' && x.status === 502);
  assert.ok(rec, 'chat 502 usage record exists');
  for (const k of ['at', 'channel', 'ok', 'status', 'model', 'account', 'durationMs', 'ttftMs', 'inputTokens', 'outputTokens', 'reuse', 'stream']) {
    assert.ok(Object.prototype.hasOwnProperty.call(rec, k), `usage record missing ${k}`);
  }
  assert.equal(rec.ok, false);
  assert.equal(rec.status, 502);
});

test('Task 4->6 seam: limits config is accepted and default values do not reject a single (even large) request', async () => {
  const exPath = path.join(REPO, 'doubao-proxy', 'doubao-config.example.json');
  const ex = JSON.parse(fs.readFileSync(exPath, 'utf8'));
  assert.equal(typeof ex.limits, 'object');
  assert.notEqual(ex.limits, null);
  for (const [k, v] of Object.entries(LIMITS_DEFAULT)) assert.equal(ex.limits[k], v, `example limits.${k}`);

  const normal = await postMessages({ model: 'x', messages: [{ role: 'user', content: 'hello' }] });
  assert.ok([200, 502].includes(normal.status), `normal single request status=${normal.status}`);
  assert.notEqual(normal.status, 400);
  assert.notEqual(normal.status, 429);
  assert.notEqual(normal.status, 503);

  const big = await postMessages({ model: 'x', messages: [{ role: 'user', content: 'x'.repeat(140000) }] }, API_KEY, 6000);
  assert.ok([200, 502].includes(big.status), `large single request status=${big.status}`);
  assert.notEqual(big.status, 400);
  assert.notEqual(big.status, 429);
  assert.notEqual(big.status, 503);
});

test('Task 1->6 seam: server startup migrates legacy plaintext account file into encrypted vault', async () => {
  const dir = mkTmp('doubao-gate-task6-vault-');
  const statePath = path.join(dir, 'doubao-auth-1.json');
  const deviceId = '7123456789012345';
  fs.writeFileSync(statePath, JSON.stringify({
    version: 1,
    cookies: '',
    savedAt: '',
    device: { deviceId, webId: '7612345678901234567', fp: 'verify_oracle' },
  }, null, 2), 'utf8');

  let s;
  try {
    s = await startServer({ dataDir: dir, config: { slots: 1 } });
    const st = await req(`${s.base}/admin/status`, { headers: { 'x-api-key': API_KEY } });
    assert.equal(st.status, 200);
    assert.equal(st.json.slots.length, 1);
    assert.equal(st.json.slots[0].slot, 1);
    assert.equal(st.json.slots[0].loggedIn, false);
    assert.equal(st.text.includes(deviceId), false);
    assert.equal(st.text.includes('sessionid='), false);

    const raw = fs.readFileSync(statePath, 'utf8');
    const obj = JSON.parse(raw);
    assert.equal(obj.format, 'doubao-auth-vault/aes256gcm/v1');
    assert.equal(typeof obj.nonce, 'string');
    assert.equal(typeof obj.ciphertext, 'string');
    assert.equal(raw.includes(deviceId), false);
    const keyPath = path.join(dir, '.doubao-vault.key');
    assert.equal(fs.existsSync(keyPath), true);
    assert.equal(fs.statSync(keyPath).size, 32);
  } finally {
    if (s) await s.stop();
    rmDir(dir);
  }
});

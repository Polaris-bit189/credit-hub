// Gate-Cmd: node --test tests/acceptance/m2_gate_exit.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOpenAIChatSink } from '../../doubao-proxy/core/openai-chat.mjs';
import {
  decodeResponsesRequest,
  validateResponsesRequest,
  createResponsesSink,
} from '../../doubao-proxy/core/responses.mjs';
import {
  ResponseStoreError,
  createResponseStore,
} from '../../doubao-proxy/responses-store.mjs';
import { RequestValidationError } from '../../doubao-proxy/core/request.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m2-exit-key';
const USAGE_KEYS = ['at', 'channel', 'ok', 'status', 'model', 'account', 'durationMs', 'ttftMs', 'inputTokens', 'outputTokens', 'reuse', 'stream'];
const LIMITS_DEFAULT = { perSlotConcurrency: 2, queueTimeoutMs: 120000, largeRequestBytes: 131072, largeRequestBudget: 6, largeRequestWindowMs: 120000 };

let tmpDir;
let srv;
const SEED_DEVICE_ID = '7123456789012345';

function fakeRes() {
  const headers = {};
  const chunks = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers,
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete headers[String(k).toLowerCase()]; },
    writeHead(status, h = {}) { res.statusCode = status; for (const [k, v] of Object.entries(h)) headers[String(k).toLowerCase()] = v; res.headersSent = true; },
    write(chunk) { res.headersSent = true; chunks.push(String(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(String(chunk)); res.headersSent = true; res.writableEnded = true; },
  };
  res.text = () => chunks.join('');
  return res;
}

function parseSse(text) {
  return text.split('\n\n').filter((f) => f.trim() !== '').map((frame) => {
    const s = frame.trim();
    if (s === 'data: [DONE]') return { event: null, data: '[DONE]' };
    const m = /^(?:event: ([^\n]+)\n)?data: (.+)$/s.exec(s);
    assert.ok(m, `bad frame: ${s.slice(0, 120)}`);
    return { event: m[1] || null, data: JSON.parse(m[2]) };
  });
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer({ dataDir, config = {} }) {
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
    if (proc.exitCode !== null) throw new Error(`server exited: ${stderr}`);
    try { const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch {}
    if (Date.now() - t0 > 15000) { try { proc.kill(); } catch {}; throw new Error(`health timeout: ${stderr}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dataDir,
    stop: async () => {
      if (proc.exitCode === null) {
        try { proc.kill(); } catch {}
        await new Promise((resolve) => { const t = setTimeout(resolve, 3000); t.unref?.(); proc.once('exit', () => { clearTimeout(t); resolve(); }); });
      }
    },
  };
}

async function req(url, { timeout = 6000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

before(async () => {
  tmpDir = mkTmp('doubao-m2-gate-exit-');
  fs.writeFileSync(path.join(tmpDir, 'doubao-auth-1.json'), JSON.stringify({
    version: 1,
    cookies: '',
    savedAt: '',
    device: { deviceId: SEED_DEVICE_ID, webId: '7612345678901234567', fp: 'verify_oracle_m2' },
  }, null, 2), 'utf8');
  srv = await startServer({ dataDir: tmpDir, config: { limits: { ...LIMITS_DEFAULT } } });
});

after(async () => {
  if (srv) await srv.stop();
  if (tmpDir) rmDir(tmpDir);
});

function post(p, body, key = API_KEY, timeout = 6000) {
  return req(`${srv.base}${p}`, {
    method: 'POST',
    timeout,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: JSON.stringify(body),
  });
}

test('exit 1: M1 test suite stays green with zero skipped and /v1/messages behavior is unchanged', () => {
  const testsDir = path.join(REPO, 'tests');
  const files = fs.readdirSync(testsDir)
    .filter((f) => f.endsWith('.test.mjs') && fs.statSync(path.join(testsDir, f)).isFile())
    .sort();
  assert.ok(files.length > 0, 'expected existing test files');
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--test', ...files.map((f) => path.join('tests', f))], {
    cwd: REPO,
    env: childEnv,
    encoding: 'utf8',
    timeout: 180000,
  });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(res.status, 0, `test suite failed\n${out.slice(-4000)}`);
  assert.match(out, /(?:#|ℹ)\s*skipped\s+0\b/, 'no skipped tests');
  const total = out.match(/(?:#|ℹ)\s*tests\s+(\d+)/);
  const pass = out.match(/(?:#|ℹ)\s*pass\s+(\d+)/);
  assert.ok(total && Number(total[1]) > 0, 'tests count > 0');
  assert.ok(pass && Number(pass[1]) === Number(total[1]), 'all tests passed');
});

test('exit 1+2: /v1/messages Anthropic shapes unchanged; OpenAI Chat streaming chunk sequence + non-stream fields', async () => {
  const noKey = await post('/v1/messages', { model: 'x', messages: [{ role: 'user', content: 'hi' }] }, null);
  assert.equal(noKey.status, 401);
  assert.equal(noKey.json?.type, 'error');
  assert.equal(noKey.json?.error?.type, 'authentication_error');

  const bad = await post('/v1/messages', { model: 'x', messages: [] });
  assert.equal(bad.status, 400);
  assert.equal(bad.json?.type, 'error');
  assert.equal(bad.json?.error?.type, 'invalid_request_error');
  assert.equal(bad.json?.error?.param, 'messages');
  assert.equal(typeof bad.json?.error?.code, 'string');

  const upstream = await post('/v1/messages', { model: 'exit-anthropic', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(upstream.status, 502);
  assert.equal(upstream.json?.type, 'error');
  assert.equal(upstream.json?.error?.type, 'upstream_error');
  assert.equal(typeof upstream.json?.error?.message, 'string');

  // M2 exit 2: OpenAI Chat streaming sequence ends with [DONE]
  const sres = fakeRes();
  const sink = createOpenAIChatSink(sres, { request: { stream: true, model: 'm-chat' }, includeUsage: true });
  sink.start();
  sink.thinking('t');
  sink.text('hello');
  sink.toolUse({ id: 'call_1', name: 'f', input: { a: 1 } });
  sink.finish({ blocks: [{ type: 'text', text: 'hello' }], stopReason: 'tool_use', usage: { inputTokens: 2, outputTokens: 3 } });
  const frames = parseSse(sres.text());
  assert.ok(frames.length > 2);
  assert.deepEqual(frames[frames.length - 1].data, '[DONE]');
  for (const f of frames.slice(0, -1)) {
    assert.equal(f.data.object, 'chat.completion.chunk');
    assert.ok(Array.isArray(f.data.choices));
  }
  assert.ok(frames.some((f) => f.data.choices?.[0]?.delta?.reasoning_content === 't'));
  assert.ok(frames.some((f) => f.data.choices?.[0]?.delta?.content === 'hello'));
  assert.ok(frames.some((f) => f.data.choices?.[0]?.delta?.tool_calls));
  assert.ok(frames.some((f) => f.data.choices?.[0]?.finish_reason != null));
  assert.equal(sres.writableEnded, true);

  // M2 exit 2: OpenAI Chat non-stream contains usage, tool_calls, reasoning_content
  const nres = fakeRes();
  const nsink = createOpenAIChatSink(nres, { request: { stream: false, model: 'm-chat' } });
  nsink.finish({
    blocks: [
      { type: 'thinking', thinking: 'why' },
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 2, outputTokens: 3 },
  });
  const body = JSON.parse(nres.text());
  assert.equal(body.object, 'chat.completion');
  assert.ok(body.usage && typeof body.usage.total_tokens === 'number');
  assert.equal(body.choices[0].message.tool_calls.length, 1);
  assert.equal(typeof body.choices[0].message.reasoning_content, 'string');
});

test('exit 3: Responses streaming state machine, store:false propagation and whitelist 400 on HTTP', async () => {
  // M2 exit 3: state machine response.created -> output_item.* -> response.completed
  const res = fakeRes();
  const sink = createResponsesSink(res, { request: { stream: true, model: 'm-resp' } });
  sink.start();
  sink.thinking('why');
  sink.text('hello');
  sink.toolUse({ id: 'call_1', name: 'f', input: { a: 1 } });
  sink.finish({
    blocks: [
      { type: 'thinking', thinking: 'why' },
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } },
    ],
    stopReason: 'end_turn',
    usage: { inputTokens: 2, outputTokens: 3 },
  });
  const frames = parseSse(res.text());
  const names = frames.map((f) => f.event);
  assert.equal(names[0], 'response.created');
  assert.equal(names[names.length - 1], 'response.completed');
  assert.ok(names.includes('response.output_item.added'));
  assert.ok(names.includes('response.output_item.done'));
  assert.ok(names.includes('response.content_part.added'));
  assert.ok(names.includes('response.output_text.delta'));
  for (let i = 0; i < frames.length; i++) assert.equal(frames[i].data.sequence_number, i);
  const completed = frames[frames.length - 1].data.response;
  assert.equal(completed.status, 'completed');
  assert.ok(Array.isArray(completed.output) && completed.output.length === 3);
  assert.equal(completed.usage.total_tokens, 5);

  // M2 exit 3: store:false propagates and store is memory-only (no implicit cache write)
  const decoded = decodeResponsesRequest({ model: 'm-resp', input: 'hi', store: false });
  assert.equal(decoded.store, false);
  assert.equal(decodeResponsesRequest({ model: 'm-resp', input: 'hi' }).store, true);
  const store = createResponseStore({});
  assert.throws(
    () => store.get('owner', 'resp_never_stored'),
    (e) => e instanceof ResponseStoreError && e.code === 'response_not_found' && e.status === 404,
  );
  assert.equal(store.stats().entries, 0);

  // M2 exit 3: unknown/unsupported fields explicitly 400, never silently ignored
  assert.throws(
    () => validateResponsesRequest({ model: 'm', input: 'hi', not_a_field: 1 }),
    (e) => e instanceof RequestValidationError && e.code === 'unsupported_parameter' && e.param === 'not_a_field',
  );
  assert.throws(
    () => validateResponsesRequest({ model: 'm', input: 'hi', include: ['bogus'] }),
    (e) => e instanceof RequestValidationError && e.code === 'unsupported_parameter' && e.param === 'include',
  );

  const chatUnknown = await post('/v1/chat/completions', { model: 'x', messages: [{ role: 'user', content: 'hi' }], unsupported_field: true });
  assert.equal(chatUnknown.status, 400);
  assert.equal(chatUnknown.json?.error?.code, 'unsupported_parameter');
  assert.equal(chatUnknown.json?.error?.param, 'unsupported_field');
  assert.equal(chatUnknown.json?.error?.type, 'invalid_request_error');

  const respUnknown = await post('/v1/responses', { model: 'x', input: 'hi', unsupported_field: true });
  assert.equal(respUnknown.status, 400);
  assert.equal(respUnknown.json?.error?.code, 'unsupported_parameter');
  assert.equal(respUnknown.json?.error?.param, 'unsupported_field');
  assert.equal(respUnknown.json?.error?.type, 'invalid_request_error');

  const respBadInclude = await post('/v1/responses', { model: 'x', input: 'hi', include: ['bogus'] });
  assert.equal(respBadInclude.status, 400);
  assert.equal(respBadInclude.json?.error?.code, 'unsupported_parameter');
  assert.equal(respBadInclude.json?.error?.param, 'include');
});

test('exit 4: all three protocols write M1 usage ledger under limits/vault constraints without leaking secrets', async () => {
  const anth = await post('/v1/messages', { model: 'exit-anthropic', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(anth.status, 502);
  assert.equal(anth.json?.error?.type, 'upstream_error');

  const chat = await post('/v1/chat/completions', { model: 'exit-chat', messages: [{ role: 'user', content: 'hello' }] });
  assert.equal(chat.status, 502);
  assert.equal(chat.json?.error?.type, 'server_error');

  const resp = await post('/v1/responses', { model: 'exit-responses', input: 'hello', store: false });
  assert.equal(resp.status, 502);
  assert.equal(resp.json?.error?.type, 'server_error');

  const large = await post('/v1/responses', { model: 'exit-large', input: 'y'.repeat(140000), store: false }, API_KEY, 8000);
  assert.ok([200, 502].includes(large.status), `large request routed status=${large.status}`);
  assert.notEqual(large.status, 400);
  assert.notEqual(large.status, 429);

  for (const r of [chat, resp, large]) {
    assert.equal(r.text.includes('sessionid='), false, 'response must not leak cookie');
    assert.equal(r.text.includes(SEED_DEVICE_ID), false, 'response must not leak device credentials');
  }

  const usage = await req(`${srv.base}/admin/usage?days=7`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(usage.status, 200);
  assert.ok(usage.json.total >= 4, `usage total=${usage.json.total}`);
  assert.ok(usage.json.errors >= 4, `usage errors=${usage.json.errors}`);

  const usageDir = path.join(srv.dataDir, 'usage');
  const files = fs.readdirSync(usageDir).filter((f) => /^doubao-usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  assert.ok(files.length >= 1, 'usage JSONL file exists');
  const records = [];
  for (const f of files) {
    const raw = fs.readFileSync(path.join(usageDir, f), 'utf8');
    assert.equal(raw.includes('sessionid='), false, 'usage file must not contain cookie');
    assert.equal(raw.includes(SEED_DEVICE_ID), false, 'usage file must not contain device credentials');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { records.push(JSON.parse(line)); } catch {}
    }
  }
  for (const model of ['exit-anthropic', 'exit-chat', 'exit-responses']) {
    const rec = records.find((x) => x.model === model && x.status === 502);
    assert.ok(rec, `usage record for ${model} exists (three protocols share ledger)`);
    assert.equal(rec.ok, false);
    assert.ok(['chat', 'acp'].includes(rec.channel), `channel=${rec.channel}`);
    for (const k of USAGE_KEYS) assert.ok(Object.prototype.hasOwnProperty.call(rec, k), `usage record missing ${k}`);
  }

  // Vault constraint: seeded legacy plaintext account migrated to encrypted envelope
  const rawState = fs.readFileSync(path.join(srv.dataDir, 'doubao-auth-1.json'), 'utf8');
  const env = JSON.parse(rawState);
  assert.equal(env.format, 'doubao-auth-vault/aes256gcm/v1');
  assert.equal(typeof env.nonce, 'string');
  assert.equal(typeof env.ciphertext, 'string');
  assert.equal(rawState.includes(SEED_DEVICE_ID), false);
  const vaultKey = path.join(srv.dataDir, '.doubao-vault.key');
  assert.equal(fs.existsSync(vaultKey), true);
  assert.equal(fs.statSync(vaultKey).size, 32);

  const ex = JSON.parse(fs.readFileSync(path.join(REPO, 'doubao-proxy', 'doubao-config.example.json'), 'utf8'));
  assert.deepEqual(ex.limits, LIMITS_DEFAULT);
});

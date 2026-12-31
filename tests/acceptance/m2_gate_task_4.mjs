// Gate-Cmd: node --test tests/acceptance/m2_gate_task_4.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RequestValidationError } from '../../doubao-proxy/core/request.mjs';
import {
  REPLAY_TTL_MS,
  REPLAY_KEY_FILE,
  ResponseStoreError,
  responseOwner,
  createResponseStore,
} from '../../doubao-proxy/responses-store.mjs';
import { validateResponsesRequest, decodeResponsesRequest } from '../../doubao-proxy/core/responses.mjs';
import { createMemoryResponse, createCaptureSink } from '../../doubao-proxy/core/capture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m2-task4-key';

function mkTmp(t, prefix = 'doubao-m2-task4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} });
  return dir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m2-task4-srv-'));
  const port = await freePort();
  const cfgPath = path.join(dataDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${port}`, apiKey: API_KEY, slots: 1, chatTimeoutMs: 3000 }), 'utf8');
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

async function req(url, { timeout = 6000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

test('task4: replay token encode/decode, key file 32B/0600, owner/model/kind/tamper/ttl/size checks, sealReasoning', (t) => {
  assert.equal(REPLAY_TTL_MS, 24 * 3600 * 1000);
  assert.equal(REPLAY_KEY_FILE, 'response-replay.key');

  const dir = mkTmp(t);
  let now = 1_700_000_000_000;
  const store = createResponseStore({ dataDir: dir, now: () => now });
  const owner = responseOwner('owner-key-1');
  const messages = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'deep secret text', signature: '' }] }];

  const token = store.encode(owner, 'model-a', messages, { kind: 'reasoning' });
  assert.equal(typeof token, 'string');
  const keyPath = path.join(dir, REPLAY_KEY_FILE);
  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.statSync(keyPath).size, 32);
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  assert.equal(token.includes('deep secret text'), false);
  const envelope = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
  assert.equal(typeof envelope.format, 'string');
  assert.equal(typeof envelope.nonce, 'string');
  assert.equal(typeof envelope.ciphertext, 'string');
  assert.equal(JSON.stringify(envelope).includes('deep secret text'), false);

  const decoded = store.decode(owner, 'model-a', { type: 'reasoning', encrypted_content: token });
  assert.deepEqual(decoded, messages);
  const compactionMsgs = [{ role: 'user', content: [{ type: 'text', text: '[历史压缩摘要]\nsummary' }] }];
  const compactionToken = store.encode(owner, 'model-a', compactionMsgs, { kind: 'compaction' });
  assert.deepEqual(store.decode(owner, 'model-a', { type: 'compaction', encrypted_content: compactionToken }), compactionMsgs);

  const bad = (e) => e instanceof ResponseStoreError && e.code === 'invalid_replay_token' && e.status === 400;
  assert.throws(() => store.decode(responseOwner('other'), 'model-a', { type: 'reasoning', encrypted_content: token }), bad, 'owner binding');
  assert.throws(() => store.decode(owner, 'model-b', { type: 'reasoning', encrypted_content: token }), bad, 'model binding');
  assert.throws(() => store.decode(owner, 'model-a', { type: 'compaction', encrypted_content: token }), bad, 'kind binding');
  assert.throws(() => store.decode(owner, 'model-a', { type: 'message', encrypted_content: token }), bad, 'item.type must be reasoning/compaction');
  assert.throws(() => store.decode(owner, 'model-a', { type: 'reasoning', encrypted_content: `${token.slice(0, -4)}AAAA` }), bad, 'tampered token');
  now += REPLAY_TTL_MS + 1;
  assert.throws(() => store.decode(owner, 'model-a', { type: 'reasoning', encrypted_content: token }), bad, 'expired token');

  const huge = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'x'.repeat(33 * 1024 * 1024), signature: '' }] }];
  assert.throws(() => store.encode(owner, 'model-a', huge, { kind: 'reasoning' }), bad, 'oversize messages > 32MiB');

  const response = {
    model: 'model-a',
    output: [
      { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: 'sum' }], content: [{ type: 'reasoning_text', text: 'why' }] },
      { id: 'rs_2', type: 'reasoning', status: 'completed', encrypted_content: 'keep-me', content: [{ type: 'reasoning_text', text: 'no' }] },
      { id: 'rs_3', type: 'reasoning', status: 'completed', summary: [], content: [] },
      { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'hi', annotations: [] }] },
    ],
  };
  const originalSnapshot = JSON.stringify(response);
  const sealed = store.sealReasoning(owner, response);
  assert.equal(JSON.stringify(response), originalSnapshot, 'sealReasoning must not mutate input');
  assert.notEqual(sealed, response);
  assert.equal(typeof sealed.output[0].encrypted_content, 'string');
  assert.ok(sealed.output[0].encrypted_content.length > 0);
  const replay = store.decode(owner, 'model-a', { type: 'reasoning', encrypted_content: sealed.output[0].encrypted_content });
  const replayJson = JSON.stringify(replay);
  assert.ok(replayJson.includes('why') || replayJson.includes('sum'));
  assert.equal(sealed.output[1].encrypted_content, 'keep-me', 'existing encrypted_content preserved');
  assert.equal(sealed.output[2].encrypted_content, undefined, 'reasoning without text not sealed');
  assert.equal(sealed.output[3].encrypted_content, undefined, 'only reasoning items sealed');
});

test('task4: validate additions (previous_response_id, include, reasoning/compaction items) and decode previousMessages/replay options', () => {
  const base = { model: 'm', input: 'hi' };
  assert.equal(validateResponsesRequest({ ...base, previous_response_id: 'resp_prev' }).previous_response_id, 'resp_prev');
  assert.throws(
    () => validateResponsesRequest({ ...base, previous_response_id: '' }),
    (e) => e instanceof RequestValidationError && e.param === 'previous_response_id',
  );
  assert.equal(validateResponsesRequest({ ...base, include: ['reasoning.encrypted_content'] }).include[0], 'reasoning.encrypted_content');
  assert.throws(
    () => validateResponsesRequest({ ...base, include: ['reasoning.encrypted_content', 'other'] }),
    (e) => e instanceof RequestValidationError && e.param === 'include' && e.code === 'unsupported_parameter',
  );
  assert.throws(
    () => validateResponsesRequest({ ...base, bogus: 1 }),
    (e) => e instanceof RequestValidationError && e.param === 'bogus' && e.code === 'unsupported_parameter',
  );

  const inputWithReasoning = [
    { type: 'reasoning', encrypted_content: 'token-x' },
    { type: 'reasoning', summary: [{ type: 'summary_text', text: 's' }] },
    { type: 'message', role: 'user', content: 'q' },
  ];
  assert.equal(validateResponsesRequest({ ...base, input: inputWithReasoning }).input.length, 3);
  assert.throws(
    () => validateResponsesRequest({ ...base, input: [{ type: 'reasoning' }] }),
    (e) => e instanceof RequestValidationError && /^input/.test(e.param),
  );
  assert.equal(validateResponsesRequest({ ...base, input: [{ type: 'compaction', encrypted_content: 'token-c' }] }).input.length, 1);
  assert.throws(
    () => validateResponsesRequest({ ...base, input: [{ type: 'compaction' }] }),
    (e) => e instanceof RequestValidationError && /^input/.test(e.param),
  );
  assert.throws(
    () => validateResponsesRequest({ ...base, input: [{ type: 'compaction', encrypted_content: '' }] }),
    (e) => e instanceof RequestValidationError && /^input/.test(e.param),
  );

  const prev = [
    { role: 'user', content: 'prev question' },
    { role: 'assistant', content: [{ type: 'text', text: 'prev answer' }] },
  ];
  const withPrev = decodeResponsesRequest({ model: 'm', input: 'now question' }, { previousMessages: prev });
  assert.equal(withPrev.messages[0], prev[0]);
  assert.equal(withPrev.messages[1], prev[1]);
  assert.ok(withPrev.messages.length >= 3);
  assert.ok(JSON.stringify(withPrev.messages.slice(2)).includes('now question'));
  assert.deepEqual(withPrev.__previousMessages, prev);
  assert.equal(decodeResponsesRequest({ model: 'm', input: 'x', include: ['reasoning.encrypted_content'] }).includeEncryptedReasoning, true);
  assert.equal(decodeResponsesRequest({ model: 'm', input: 'x', include: [] }).includeEncryptedReasoning, false);
  assert.equal(decodeResponsesRequest({ model: 'm', input: 'x' }).includeEncryptedReasoning, false);

  let replayArg = null;
  const decodedReplay = decodeResponsesRequest(
    {
      model: 'm',
      input: [
        { type: 'reasoning', encrypted_content: 'token-r' },
        { type: 'message', role: 'user', content: 'q' },
      ],
    },
    {
      decodeReplay: (item) => {
        replayArg = item;
        return [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'replayed thought', signature: '' }] }];
      },
    },
  );
  assert.ok(replayArg === 'token-r' || replayArg?.encrypted_content === 'token-r', 'decodeReplay receives item/token');
  assert.ok(JSON.stringify(decodedReplay.messages).includes('replayed thought'));

  assert.throws(
    () => decodeResponsesRequest(
      { model: 'm', input: [{ type: 'reasoning', encrypted_content: 'bad-token' }] },
      { decodeReplay: () => { throw new Error('invalid token'); } },
    ),
    (e) => e instanceof RequestValidationError && e.code === 'invalid_replay_token',
  );

  const plainReasoning = decodeResponsesRequest({
    model: 'm',
    input: [{ type: 'reasoning', summary: [{ type: 'summary_text', text: 'plain think' }] }],
  });
  assert.ok(JSON.stringify(plainReasoning.messages).includes('plain think'));

  const compactionDecoded = decodeResponsesRequest(
    { model: 'm', input: [{ type: 'compaction', encrypted_content: 'token-c' }] },
    { decodeReplay: () => [{ role: 'assistant', content: [{ type: 'text', text: 'compacted summary' }] }] },
  );
  assert.ok(JSON.stringify(compactionDecoded.messages).includes('compacted summary'));
  assert.throws(
    () => decodeResponsesRequest(
      { model: 'm', input: [{ type: 'compaction', encrypted_content: 'bad-token' }] },
      { decodeReplay: () => { throw new Error('invalid compaction'); } },
    ),
    (e) => e instanceof RequestValidationError && e.code === 'invalid_compaction',
  );
  assert.throws(
    () => decodeResponsesRequest({ model: 'm', input: [{ type: 'compaction', encrypted_content: 'token-c' }] }),
    (e) => e instanceof RequestValidationError && e.code === 'invalid_compaction',
    'missing decodeReplay rejects compaction',
  );
});

test('task4: core/capture memory response and capture sink result contract', () => {
  const res = createMemoryResponse();
  assert.equal(res.statusCode, 200);
  assert.equal(res.headersSent, false);
  assert.equal(res.writableEnded, false);
  assert.equal(typeof res.headers, 'object');
  assert.equal(typeof res.socket.setNoDelay, 'function');
  res.setHeader('X-Test', 'abc');
  assert.equal(res.getHeader('X-Test'), 'abc');
  res.removeHeader('X-Test');
  assert.equal(res.getHeader('X-Test'), undefined);
  let closed = false;
  res.once('close', () => { closed = true; });
  res.writeHead(201, { 'content-type': 'text/plain' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.headersSent, true);
  res.write('hello ');
  res.end('world');
  assert.equal(res.writableEnded, true);
  assert.equal(closed, true, 'end emits close');
  assert.equal(res.text(), 'hello world');

  const sink = createCaptureSink();
  for (const fn of ['start', 'thinking', 'text', 'toolUse', 'closeOpen', 'finish', 'error', 'streamError', 'streamErrorEvent', 'setInputTokens']) {
    assert.equal(typeof sink[fn], 'function', `capture sink missing ${fn}`);
  }
  const blocks = [{ type: 'text', text: 'hi' }];
  const usage = { inputTokens: 1, outputTokens: 2 };
  sink.finish({ blocks, stopReason: 'end_turn', usage });
  assert.equal(sink.result.ok, true);
  assert.deepEqual(sink.result.blocks, blocks);
  assert.equal(sink.result.stopReason, 'end_turn');
  assert.deepEqual(sink.result.usage, usage);

  const sink2 = createCaptureSink();
  const info = { message: 'bad', type: 'invalid_request_error', param: 'input', code: 'bad_req' };
  sink2.error(400, info);
  assert.equal(sink2.result.ok, false);
  assert.equal(sink2.result.status, 400);
  assert.deepEqual(sink2.result.error, info);

  const sink3 = createCaptureSink();
  sink3.streamError('boom');
  assert.equal(sink3.result.ok, false);
  const sink4 = createCaptureSink();
  sink4.streamErrorEvent({ message: 'boom', type: 'invalid_request_error', code: 'x' });
  assert.equal(sink4.result.ok, false);

  const sink5 = createCaptureSink();
  sink5.thinking('t');
  sink5.text('x');
  sink5.finish({ blocks: [], stopReason: 'end_turn', usage: { inputTokens: 0, outputTokens: 0 } });
  assert.equal(sink5.result.ok, true);
  assert.deepEqual(sink5.result.blocks, []);

  const captureSrc = fs.readFileSync(path.join(REPO, 'doubao-proxy', 'core', 'capture.mjs'), 'utf8');
  for (const re of [/(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g, /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g]) {
    for (const m of captureSrc.matchAll(re)) {
      assert.ok(m[1].startsWith('node:') || m[1].startsWith('.'), `capture.mjs non-builtin import ${m[1]}`);
    }
  }
});

test('task4 seam: Responses resource endpoints, previous_response_id and compact error mapping; .gitignore replay key', async () => {
  const gitignore = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8');
  assert.match(gitignore, /(^|\n)\s*response-replay\.key\s*(\n|$)/);

  const srv = await startServer();
  try {
    const hdr = { 'x-api-key': API_KEY };
    const jsonHeaders = { ...hdr, 'content-type': 'application/json' };

    for (const [method, p] of [['GET', '/v1/responses/resp_missing'], ['DELETE', '/v1/responses/resp_missing'], ['GET', '/v1/responses/resp_missing/input_items']]) {
      const noKey = await req(`${srv.base}${p}`, { method });
      assert.equal(noKey.status, 401, `${method} ${p} no key`);
      assert.equal(noKey.json?.error?.type, 'invalid_request_error');
      assert.equal(noKey.json?.error?.code, 'invalid_api_key');
      assert.equal(noKey.json?.error?.param, null);

      const missing = await req(`${srv.base}${p}`, { method, headers: hdr });
      assert.equal(missing.status, 404, `${method} ${p} missing`);
      assert.equal(missing.json?.error?.type, 'invalid_request_error');
      assert.equal(missing.json?.error?.code, 'response_not_found');
      assert.equal(typeof missing.json?.error?.message, 'string');
    }

    const prevMissing = await req(`${srv.base}/v1/responses`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'm', input: 'hi', previous_response_id: 'resp_missing' }),
    });
    assert.equal(prevMissing.status, 400);
    assert.equal(prevMissing.json?.error?.code, 'previous_response_not_found');
    assert.equal(prevMissing.json?.error?.param, 'previous_response_id');

    const compactNoKey = await req(`${srv.base}/v1/responses/compact`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'm', input: 'hi' }),
    });
    assert.equal(compactNoKey.status, 401);
    assert.equal(compactNoKey.json?.error?.code, 'invalid_api_key');

    const compactUnknown = await req(`${srv.base}/v1/responses/compact`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'm', input: 'hi', bogus: 1 }),
    });
    assert.equal(compactUnknown.status, 400);
    assert.equal(compactUnknown.json?.error?.code, 'unsupported_parameter');
    assert.equal(compactUnknown.json?.error?.param, 'bogus');

    const compactFail = await req(`${srv.base}/v1/responses/compact`, {
      method: 'POST', headers: jsonHeaders,
      body: JSON.stringify({ model: 'm', input: 'hello' }),
    });
    assert.equal(compactFail.status, 502);
    assert.equal(compactFail.json?.error?.type, 'server_error');
    assert.equal(typeof compactFail.json?.error?.message, 'string');
  } finally {
    await srv.stop();
  }
});

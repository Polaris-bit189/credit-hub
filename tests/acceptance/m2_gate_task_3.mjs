// Gate-Cmd: node --test tests/acceptance/m2_gate_task_3.mjs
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
  RESPONSE_STORE_DEFAULTS,
  ResponseStoreError,
  responseOwner,
  createResponseStore,
} from '../../doubao-proxy/responses-store.mjs';
import {
  RESPONSES_IGNORED_PARAMS,
  validateResponsesRequest,
  decodeResponsesRequest,
  responsesUsage,
  buildResponsesObject,
  canonicalAssistantFromOutput,
  createResponsesSink,
} from '../../doubao-proxy/core/responses.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m2-task3-key';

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

function parseSseFrames(text) {
  return text.split('\n\n').filter((f) => f.trim() !== '').map((frame) => {
    const m = /^event: ([^\n]+)\ndata: (.+)$/s.exec(frame.trim());
    assert.ok(m, `bad SSE frame: ${frame.slice(0, 160)}`);
    return { event: m[1], data: JSON.parse(m[2]) };
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m2-task3-'));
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

test('task3: response store defaults, owner hash, put/get/delete roundtrip and error shape', () => {
  assert.deepEqual(RESPONSE_STORE_DEFAULTS, { ttlMs: 3600000, maxEntries: 128, maxBytes: 64 * 1024 * 1024 });
  assert.equal(new ResponseStoreError('x') instanceof Error, true);
  assert.equal(new ResponseStoreError('x').code, 'response_not_found');
  assert.equal(new ResponseStoreError('x').status, 404);

  const ownerA = responseOwner('api-key-a');
  const ownerA2 = responseOwner('api-key-a');
  const ownerB = responseOwner('api-key-b');
  assert.match(ownerA, /^[0-9a-f]{64}$/);
  assert.equal(ownerA, ownerA2);
  assert.notEqual(ownerA, ownerB);

  const store = createResponseStore({});
  const response = { id: 'resp_1', object: 'response', model: 'm', output: [] };
  assert.equal(store.put(ownerA, response, { history: [{ role: 'user', content: 'hi' }], inputItems: [{ type: 'message' }] }), true);
  const got = store.get(ownerA, 'resp_1');
  assert.deepEqual(got.response, response);
  assert.deepEqual(got.history, [{ role: 'user', content: 'hi' }]);
  assert.deepEqual(got.inputItems, [{ type: 'message' }]);
  const st = store.stats();
  assert.equal(st.entries, 1);
  assert.ok(typeof st.bytes === 'number' && st.bytes > 0);

  const missing = (owner, id) => (e) => e instanceof ResponseStoreError && e.code === 'response_not_found' && e.status === 404;
  assert.throws(() => store.get(ownerA, 'resp_nope'), missing());
  assert.throws(() => store.get(ownerB, 'resp_1'), missing(), 'owner mismatch hides entry');
  assert.throws(() => store.delete(ownerB, 'resp_1'), missing());
  assert.throws(() => store.delete(ownerA, 'resp_nope'), missing());

  const replacement = { ...response, output: [{ type: 'message' }] };
  assert.equal(store.put(ownerA, replacement, { history: [], inputItems: [] }), true, 'duplicate id overwrites');
  assert.deepEqual(store.get(ownerA, 'resp_1').response, replacement);
  assert.equal(store.stats().entries, 1);

  store.delete(ownerA, 'resp_1');
  assert.equal(store.stats().entries, 0);
  assert.throws(() => store.get(ownerA, 'resp_1'), missing());
});

test('task3: response store TTL expiry, LRU eviction, entry cap and oversized rejection', () => {
  let now = 1_000_000;
  const store = createResponseStore({ now: () => now, ttlMs: 1000, maxEntries: 2, maxBytes: 1_000_000 });
  const mk = (id) => ({ id, object: 'response', model: 'm', output: [] });
  const ref = (id, owner = 'o1') => store.put(owner, mk(id), { history: [], inputItems: [] });
  assert.equal(ref('resp_1'), true);
  assert.equal(ref('resp_2'), true);
  assert.equal(ref('resp_3'), true);

  const missing = (e) => e instanceof ResponseStoreError && e.code === 'response_not_found' && e.status === 404;
  assert.throws(() => store.get('o1', 'resp_1'), missing, 'oldest evicted at maxEntries');
  assert.ok(store.get('o1', 'resp_2'));
  assert.ok(store.get('o1', 'resp_3'));
  assert.equal(store.stats().entries, 2);

  now += 100;
  assert.ok(store.get('o1', 'resp_2'), 'touch refreshes LRU');
  assert.equal(ref('resp_4'), true);
  assert.throws(() => store.get('o1', 'resp_3'), missing, 'LRU victim evicted, refreshed entry kept');
  assert.ok(store.get('o1', 'resp_2'));
  assert.ok(store.get('o1', 'resp_4'));

  now += 1001;
  assert.throws(() => store.get('o1', 'resp_2'), missing, 'TTL expired entry reports 404');

  const small = createResponseStore({ maxBytes: 30 });
  assert.equal(small.put('o1', { id: 'resp_big', object: 'response', model: 'm', output: [{ type: 'message', text: 'x'.repeat(200) }] }, { history: [], inputItems: [] }), false);
  assert.throws(() => small.get('o1', 'resp_big'), missing);
  assert.equal(small.stats().entries, 0);
});

test('task3: responses validate whitelist/decode canonical/usage helper', () => {
  assert.deepEqual([...RESPONSES_IGNORED_PARAMS].sort(), [
    'metadata', 'prompt_cache_key', 'prompt_cache_options', 'prompt_cache_retention', 'safety_identifier',
    'service_tier', 'temperature', 'top_p', 'truncation', 'user',
  ].sort());

  const valid = {
    model: 'm',
    input: 'hello',
    instructions: 'be terse',
    stream: false,
    store: false,
    include: [],
    reasoning: { effort: 'high' },
    max_output_tokens: 64,
    tools: [{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }],
    tool_choice: { type: 'function', name: 'f' },
    parallel_tool_calls: true,
    temperature: 0.2,
  };
  assert.equal(validateResponsesRequest(valid), valid);

  assert.throws(
    () => validateResponsesRequest({ model: 'm', input: 'hi', mystery_field: 1 }),
    (e) => e instanceof RequestValidationError && e.param === 'mystery_field' && e.code === 'unsupported_parameter',
  );
  assert.throws(
    () => validateResponsesRequest({ model: 'm', input: 'hi', include: ['bogus'] }),
    (e) => e instanceof RequestValidationError && e.param === 'include' && e.code === 'unsupported_parameter',
  );
  assert.throws(
    () => validateResponsesRequest({ model: 'm', input: [] }),
    (e) => e instanceof RequestValidationError && /^input/.test(e.param),
  );
  const imgValid = {
    model: 'm',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/i.png' }] }],
  };
  assert.equal(validateResponsesRequest(imgValid), imgValid, 'M3: 合法 input_image 通过校验');
  assert.throws(
    () => validateResponsesRequest({
      model: 'm',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'ftp://x/i.png' }] }],
    }),
    (e) => e instanceof RequestValidationError && /image_url/.test(String(e.param)) && /图片/.test(e.message),
  );

  const decoded = decodeResponsesRequest({
    model: 'm',
    instructions: 'INST',
    input: [
      { type: 'message', role: 'system', content: 'SYS' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'prior' }] },
      { type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{"a":1}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ],
    store: false,
    include: [],
    reasoning: { effort: 'high' },
    max_output_tokens: 64,
  });
  assert.equal(decoded.protocol, 'openai-responses');
  assert.equal(decoded.model, 'm');
  assert.equal(decoded.store, false);
  assert.equal(decoded.includeEncryptedReasoning, false);
  assert.deepEqual(decoded.__previousMessages, []);
  assert.equal(decoded.__raw.model, 'm');
  assert.deepEqual(decoded.metadata, { effort: 'high' });
  assert.equal(decoded.max_tokens, 64);
  const sysJson = JSON.stringify(decoded.system);
  assert.ok(sysJson.includes('INST') && sysJson.includes('SYS'), 'instructions + system message merged');
  assert.ok(JSON.stringify(decoded.messages).includes('prior'));
  const toolUse = decoded.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'tool_use');
  assert.ok(toolUse && toolUse.name === 'f' && toolUse.input && toolUse.input.a === 1, 'function_call -> tool_use');
  assert.ok(toolUse.id === 'call_1' || toolUse.call_id === 'call_1');
  const toolResult = decoded.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b) => b.type === 'tool_result');
  assert.ok(toolResult && JSON.stringify(toolResult).includes('call_1') && JSON.stringify(toolResult).includes('ok'));

  const fromString = decodeResponsesRequest({ model: 'm', input: 'hello' });
  assert.deepEqual(fromString.inputItems, [{ type: 'message', role: 'user', content: 'hello' }]);
  assert.equal(fromString.store, true, 'store defaults true');

  assert.deepEqual(responsesUsage({ inputTokens: 2, outputTokens: 3 }), {
    input_tokens: 2,
    input_tokens_details: { cached_tokens: 0 },
    output_tokens: 3,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 5,
  });
});

test('task3: buildResponsesObject output items, incomplete status and canonicalAssistantFromOutput', () => {
  const raw = {
    model: 'm', instructions: 'INST', parallel_tool_calls: true, tool_choice: 'auto',
    tools: [{ type: 'function', name: 'f' }], max_output_tokens: 32,
  };
  const blocks = [
    { type: 'thinking', thinking: 'why' },
    { type: 'text', text: 'hello' },
    { type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } },
  ];
  const response = buildResponsesObject({
    model: 'm', blocks, stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 3 }, raw,
  });
  assert.equal(response.object, 'response');
  assert.match(response.id, /^resp_/);
  assert.equal(response.model, 'm');
  assert.equal(response.status, 'completed');
  assert.equal(response.incomplete_details, null);
  assert.equal(response.error, null);
  assert.equal(response.instructions, 'INST');
  assert.equal(response.parallel_tool_calls, true);
  assert.equal(response.tool_choice, 'auto');
  assert.equal(response.max_output_tokens, 32);
  assert.equal(response.output.length, 3);
  const [r, m, fc] = response.output;
  assert.equal(r.type, 'reasoning');
  assert.match(r.id, /^rs_/);
  assert.equal(r.status, 'completed');
  assert.equal(r.summary[0].type, 'summary_text');
  assert.equal(r.summary[0].text, 'why');
  assert.equal(r.content[0].type, 'reasoning_text');
  assert.equal(r.content[0].text, 'why');
  assert.equal(m.type, 'message');
  assert.match(m.id, /^msg_/);
  assert.equal(m.role, 'assistant');
  assert.equal(m.status, 'completed');
  assert.deepEqual(m.content[0], { type: 'output_text', text: 'hello', annotations: [] });
  assert.equal(fc.type, 'function_call');
  assert.match(fc.id, /^fc_/);
  assert.equal(fc.status, 'completed');
  assert.equal(fc.call_id, 'call_1');
  assert.equal(fc.name, 'f');
  assert.deepEqual(JSON.parse(fc.arguments), { a: 1 });
  assert.equal(response.usage.input_tokens, 2);
  assert.equal(response.usage.output_tokens, 3);
  assert.equal(response.usage.total_tokens, 5);

  const incomplete = buildResponsesObject({
    model: 'm', blocks: [{ type: 'text', text: 'cut' }], stopReason: 'max_tokens', usage: { inputTokens: 1, outputTokens: 2 }, raw: {},
  });
  assert.equal(incomplete.status, 'incomplete');
  assert.deepEqual(incomplete.incomplete_details, { reason: 'max_output_tokens' });

  const assistant = canonicalAssistantFromOutput(response.output);
  assert.equal(assistant.role, 'assistant');
  assert.ok(Array.isArray(assistant.content));
  const think = assistant.content.find((b) => b.type === 'thinking');
  const text = assistant.content.find((b) => b.type === 'text');
  const tu = assistant.content.find((b) => b.type === 'tool_use');
  assert.ok(think && think.thinking === 'why');
  assert.ok(text && text.text === 'hello');
  assert.ok(tu && tu.id === 'call_1' && tu.name === 'f' && tu.input && tu.input.a === 1);
});

test('task3: createResponsesSink streaming state machine, sequence numbers, onFinish and non-stream/error', () => {
  const res = fakeRes();
  let seenFinish = null;
  const sink = createResponsesSink(res, {
    request: { stream: true, model: 'm' },
    onFinish: (r) => { seenFinish = r; return { ...r, model: 'm-replaced' }; },
  });
  assert.match(sink.id, /^resp_[0-9a-f]{24}$/);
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
  assert.match(String(res.headers['content-type']), /text\/event-stream/);
  assert.equal(res.writableEnded, true);

  const frames = parseSseFrames(res.text());
  const names = frames.map((f) => f.event);
  for (let i = 0; i < frames.length; i++) {
    assert.equal(frames[i].data.type, frames[i].event, `type matches event at ${i}`);
    assert.equal(frames[i].data.sequence_number, i, 'sequence_number starts at 0 and increments');
  }
  assert.equal(names[0], 'response.created');
  assert.equal(names[1], 'response.in_progress');
  assert.equal(names[names.length - 1], 'response.completed');
  assert.equal(frames[0].data.response.status, 'in_progress');
  assert.deepEqual(frames[0].data.response.output, []);
  assert.equal(frames[0].data.response.usage, null);
  for (const ev of [
    'response.output_item.added', 'response.output_item.done',
    'response.reasoning_text.delta', 'response.reasoning_text.done',
    'response.content_part.added', 'response.content_part.done',
    'response.output_text.delta', 'response.output_text.done',
    'response.function_call_arguments.delta', 'response.function_call_arguments.done',
  ]) {
    assert.ok(names.includes(ev), `missing streaming event ${ev}`);
  }
  assert.ok(names.filter((n) => n === 'response.output_item.added').length >= 3);
  assert.ok(names.filter((n) => n === 'response.output_item.done').length >= 3);
  const completed = frames[frames.length - 1].data.response;
  assert.equal(completed.status, 'completed');
  assert.equal(completed.output.length, 3);
  assert.equal(completed.usage.input_tokens, 2);
  assert.equal(completed.usage.output_tokens, 3);
  assert.equal(completed.usage.total_tokens, 5);
  assert.ok(seenFinish, 'onFinish invoked');
  assert.equal(completed.model, 'm-replaced', 'onFinish replacement applied');

  const res2 = fakeRes();
  const sink2 = createResponsesSink(res2, {
    request: { stream: false, model: 'm' },
    onFinish: () => { throw new Error('onFinish boom'); },
  });
  assert.doesNotThrow(() => sink2.finish({
    blocks: [{ type: 'text', text: 'ok' }],
    stopReason: 'end_turn',
    usage: { inputTokens: 1, outputTokens: 1 },
  }));
  assert.equal(res2.statusCode, 200);
  const body2 = JSON.parse(res2.text());
  assert.equal(body2.object, 'response');
  assert.equal(body2.status, 'completed');
  assert.equal(body2.output[0].type, 'message');

  const errRes = fakeRes();
  const errSink = createResponsesSink(errRes, { request: { stream: false, model: 'm' } });
  errSink.error(400, { message: 'bad', type: 'invalid_request_error', param: 'input', code: 'bad_req' });
  assert.equal(errRes.statusCode, 400);
  assert.deepEqual(JSON.parse(errRes.text()), {
    error: { message: 'bad', type: 'invalid_request_error', param: 'input', code: 'bad_req' },
  });

  const failRes = fakeRes();
  const failSink = createResponsesSink(failRes, { request: { stream: true, model: 'm' } });
  failSink.start();
  failSink.text('part');
  failSink.streamError('upstream down');
  const failFrames = parseSseFrames(failRes.text());
  const last = failFrames[failFrames.length - 1];
  assert.equal(last.event, 'response.failed');
  assert.equal(last.data.response.status, 'failed');
  assert.equal(typeof last.data.response.error?.message, 'string');
  assert.ok(last.data.response.error.message.includes('upstream down'));
  assert.equal(failRes.writableEnded, true);

  const fail2Res = fakeRes();
  const fail2Sink = createResponsesSink(fail2Res, { request: { stream: true, model: 'm' } });
  fail2Sink.start();
  fail2Sink.streamErrorEvent({ message: 'bad stream', type: 'invalid_request_error', code: 'bad_code' });
  const fail2Frames = parseSseFrames(fail2Res.text());
  const last2 = fail2Frames[fail2Frames.length - 1];
  assert.equal(last2.event, 'response.failed');
  assert.equal(last2.data.response.status, 'failed');
  assert.equal(last2.data.response.error.code, 'bad_code');
  assert.equal(last2.data.response.error.message, 'bad stream');
});

test('task3 seam: POST /v1/responses returns OpenAI auth/validation/502 shapes and records usage', async () => {
  const srv = await startServer();
  try {
    const post = (body, key = API_KEY) => req(`${srv.base}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
      body: JSON.stringify(body),
    });

    const noKey = await post({ model: 'm-responses', input: 'hi' }, null);
    assert.equal(noKey.status, 401);
    assert.equal(noKey.json?.error?.type, 'invalid_request_error');
    assert.equal(noKey.json?.error?.code, 'invalid_api_key');
    assert.equal(noKey.json?.error?.param, null);

    const unknown = await post({ model: 'm-responses', input: 'hi', bogus_field: 1 });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json?.error?.code, 'unsupported_parameter');
    assert.equal(unknown.json?.error?.param, 'bogus_field');
    assert.equal(unknown.json?.type, undefined);

    const badInclude = await post({ model: 'm-responses', input: 'hi', include: ['bogus'] });
    assert.equal(badInclude.status, 400);
    assert.equal(badInclude.json?.error?.code, 'unsupported_parameter');
    assert.equal(badInclude.json?.error?.param, 'include');

    const img = await post({
      model: 'm-responses',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/i.png' }] }],
    });
    assert.equal(img.status, 502, 'M3: 合法 input_image 走通道（隔离未登录为 502 而非 400）');

    const imgBad = await post({
      model: 'm-responses',
      input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'ftp://x/i.png' }] }],
    });
    assert.equal(imgBad.status, 400);
    assert.match(String(imgBad.json?.error?.param || ''), /image_url/);
    assert.match(imgBad.json?.error?.message || '', /图片/);

    const upstreamFail = await post({ model: 'm-responses', input: 'hello', store: false });
    assert.equal(upstreamFail.status, 502);
    assert.equal(upstreamFail.json?.error?.type, 'server_error');
    assert.equal(upstreamFail.json?.error?.param, null);
    assert.equal(Object.prototype.hasOwnProperty.call(upstreamFail.json.error, 'code'), true);
    assert.ok(upstreamFail.json.error.code === null || typeof upstreamFail.json.error.code === 'string');

    const usage = await req(`${srv.base}/admin/usage?days=7`, { headers: { 'x-api-key': API_KEY } });
    assert.equal(usage.status, 200);
    assert.ok(usage.json.total >= 1 && usage.json.errors >= 1);
    const usageDir = path.join(srv.dataDir, 'usage');
    const files = fs.readdirSync(usageDir).filter((f) => /^doubao-usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
    const records = [];
    for (const f of files) {
      for (const line of fs.readFileSync(path.join(usageDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch {}
      }
    }
    const rec = records.find((x) => x.model === 'm-responses' && x.status === 502);
    assert.ok(rec, 'responses 502 usage record exists');
    assert.equal(rec.ok, false);
  } finally {
    await srv.stop();
  }
});

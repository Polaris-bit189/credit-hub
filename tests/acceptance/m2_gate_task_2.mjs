// Gate-Cmd: node --test tests/acceptance/m2_gate_task_2.mjs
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
  OPENAI_CHAT_IGNORED_PARAMS,
  validateOpenAIChatRequest,
  decodeOpenAIChatRequest,
  parseToolArguments,
  openAIChatUsage,
  openaiErrorBody,
  createOpenAIChatSink,
} from '../../doubao-proxy/core/openai-chat.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m2-task2-key';
const USAGE_KEYS = ['at', 'channel', 'ok', 'status', 'model', 'account', 'durationMs', 'ttftMs', 'inputTokens', 'outputTokens', 'reuse', 'stream'];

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

function parseDataFrames(text) {
  const frames = [];
  let done = false;
  for (const raw of text.split('\n\n')) {
    const s = raw.trim();
    if (!s) continue;
    if (s === 'data: [DONE]') { done = true; continue; }
    const m = /^data: (.+)$/s.exec(s);
    assert.ok(m, `bad data frame: ${s.slice(0, 120)}`);
    frames.push(JSON.parse(m[1]));
  }
  return { frames, done };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m2-task2-'));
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

test('task2: exports, ignored whitelist and strict validateOpenAIChatRequest', () => {
  assert.equal(Array.isArray(OPENAI_CHAT_IGNORED_PARAMS), true);
  assert.deepEqual([...OPENAI_CHAT_IGNORED_PARAMS].sort(), [
    'frequency_penalty', 'logit_bias', 'logprobs', 'metadata', 'presence_penalty', 'prompt_cache_key',
    'prompt_cache_options', 'prompt_cache_retention', 'safety_identifier', 'seed', 'service_tier', 'store',
    'temperature', 'top_logprobs', 'top_p', 'user',
  ].sort());

  const payload = {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    stream_options: { include_usage: true },
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
    parallel_tool_calls: true,
    max_tokens: 32,
    max_completion_tokens: 64,
    reasoning_effort: 'high',
    n: 1,
    temperature: 0.2,
    seed: 7,
    metadata: { a: 1 },
  };
  assert.equal(validateOpenAIChatRequest(payload), payload);

  assert.throws(
    () => validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], mystery_field: 1 }),
    (e) => e instanceof RequestValidationError && e.param === 'mystery_field' && e.code === 'unsupported_parameter',
  );
  assert.throws(
    () => validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], n: 2 }),
    (e) => e instanceof RequestValidationError && e.param === 'n',
  );
  const imgValid = {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] }],
  };
  assert.equal(validateOpenAIChatRequest(imgValid), imgValid, 'M3: 合法 image_url 通过校验');
  assert.throws(
    () => validateOpenAIChatRequest({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'ftp://x/a.png' } }] }],
    }),
    (e) => e instanceof RequestValidationError && /image_url/.test(String(e.param)) && /图片/.test(e.message),
  );
});

test('task2: decodeOpenAIChatRequest canonicalization covers system, tools, tool_result, reasoning and usage flag', () => {
  const payload = {
    model: 'm',
    stream: true,
    stream_options: { include_usage: true },
    max_completion_tokens: 321,
    max_tokens: 111,
    reasoning_effort: 'high',
    messages: [
      { role: 'system', content: 'SYS' },
      { role: 'developer', content: 'DEV' },
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: 'visible',
        reasoning_content: 'pondering',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{"a":1}' } },
          { id: 'call_2', type: 'function', function: { name: 'g', arguments: '{bad json' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'result text' },
    ],
    tools: [{ type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } }],
  };
  const c = decodeOpenAIChatRequest(payload);
  assert.equal(c.protocol, 'openai-chat');
  assert.equal(c.model, 'm');
  assert.equal(c.stream, true);
  assert.equal(c.max_tokens, 321);
  assert.deepEqual(c.metadata, { effort: 'high' });
  assert.equal(c.__includeUsage, true);
  const sysJson = JSON.stringify(c.system);
  assert.ok(sysJson.includes('SYS') && sysJson.includes('DEV'), 'system/developer merged into system');

  const assistant = c.messages.find((m) => m.role === 'assistant');
  assert.ok(assistant && Array.isArray(assistant.content), 'assistant content is block array');
  const think = assistant.content.find((b) => b.type === 'thinking');
  assert.ok(think && think.thinking === 'pondering', 'reasoning_content maps to thinking block');
  const toolUses = assistant.content.filter((b) => b.type === 'tool_use');
  assert.equal(toolUses.length, 2);
  const call1 = toolUses.find((b) => b.id === 'call_1');
  assert.ok(call1 && call1.name === 'f' && call1.input && call1.input.a === 1);
  const call2 = toolUses.find((b) => b.id === 'call_2');
  assert.ok(call2 && call2.name === 'g' && call2.input && typeof call2.input === 'object');
  assert.ok(JSON.stringify(call2.input).includes('bad'), 'bad tool arguments tolerated');

  const toolMsg = c.messages.find((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'));
  assert.ok(toolMsg, 'tool message maps to user tool_result');
  const tr = toolMsg.content.find((b) => b.type === 'tool_result');
  assert.ok(JSON.stringify(tr).includes('result text'), 'tool_result keeps tool content');
  assert.ok((tr.tool_use_id === 'call_1' || tr.tool_call_id === 'call_1'), 'tool_result references tool_call_id');

  assert.equal(c.tools.length, 1);
  assert.equal(c.tools[0].name, 'f');
  assert.equal(c.tools[0].description, 'd');
  assert.deepEqual(c.tools[0].input_schema, { type: 'object' });

  const minimal = decodeOpenAIChatRequest({ model: 'm', max_tokens: 12, messages: [{ role: 'user', content: 'x' }] });
  assert.equal(minimal.__includeUsage, false);
  assert.equal(minimal.max_tokens, 12);
  assert.equal(Object.prototype.hasOwnProperty.call(minimal, 'metadata'), false);
});

test('task2: parseToolArguments, openAIChatUsage and openaiErrorBody mappings', () => {
  assert.deepEqual(parseToolArguments('{"x":1,"y":[2]}'), { x: 1, y: [2] });
  let bad;
  assert.doesNotThrow(() => { bad = parseToolArguments('{bad'); });
  assert.ok(bad && typeof bad === 'object' && !Array.isArray(bad));

  assert.deepEqual(openAIChatUsage(10, 5), { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
  assert.deepEqual(openaiErrorBody({ message: 'm', type: 'upstream_error' }), {
    error: { message: 'm', type: 'server_error', param: null, code: null },
  });
  assert.equal(openaiErrorBody({ message: 'm', type: 'api_error' }).error.type, 'server_error');
  assert.equal(openaiErrorBody({ message: 'm', type: 'authentication_error' }).error.type, 'invalid_request_error');
  assert.deepEqual(openaiErrorBody({ message: 'm', type: 'invalid_request_error', param: 'p', code: 'c' }), {
    error: { message: 'm', type: 'invalid_request_error', param: 'p', code: 'c' },
  });
});

test('task2: createOpenAIChatSink streaming chunks, usage chunk and [DONE] terminator', () => {
  const res = fakeRes();
  const sink = createOpenAIChatSink(res, { request: { stream: true, model: 'm' }, includeUsage: true });
  sink.start();
  sink.thinking('think');
  sink.text('hello');
  sink.toolUse({ id: 'call_1', name: 'f', input: { a: 1 } });
  sink.finish({
    blocks: [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } }],
    stopReason: 'tool_use',
    usage: { inputTokens: 4, outputTokens: 6 },
  });
  assert.match(String(res.headers['content-type']), /text\/event-stream/);
  assert.equal(res.writableEnded, true);
  const { frames, done } = parseDataFrames(res.text());
  assert.equal(done, true, 'stream ends with data: [DONE]');
  assert.ok(res.text().trimEnd().endsWith('data: [DONE]'), 'DONE is last frame');
  assert.ok(frames.length >= 5);

  const first = frames[0];
  assert.equal(first.object, 'chat.completion.chunk');
  assert.match(first.id, /^chatcmpl-/);
  assert.equal(first.choices[0].index, 0);
  assert.deepEqual(first.choices[0].delta, { role: 'assistant' });
  assert.equal(first.choices[0].finish_reason, null);
  for (const f of frames.slice(0, -1)) assert.equal(f.id, first.id, 'all chunks share id');
  for (const f of frames) assert.equal(f.object, 'chat.completion.chunk');

  assert.ok(frames.some((f) => f.choices?.[0]?.delta?.reasoning_content === 'think'), 'reasoning_content delta');
  assert.ok(frames.some((f) => f.choices?.[0]?.delta?.content === 'hello'), 'content delta');
  const toolChunk = frames.find((f) => f.choices?.[0]?.delta?.tool_calls);
  assert.ok(toolChunk, 'tool_calls delta present');
  const tc = toolChunk.choices[0].delta.tool_calls[0];
  assert.equal(tc.id, 'call_1');
  assert.equal(tc.type, 'function');
  assert.equal(tc.function.name, 'f');
  assert.equal(typeof tc.function.arguments, 'string');

  const finishChunk = frames.find((f) => f.choices?.[0]?.finish_reason != null);
  assert.ok(finishChunk, 'terminal finish_reason chunk present');
  assert.equal(finishChunk.choices[0].finish_reason, 'tool_calls');
  const usageChunk = frames.find((f) => Array.isArray(f.choices) && f.choices.length === 0);
  assert.ok(usageChunk && usageChunk.usage, 'includeUsage appends choices:[] usage chunk');
  assert.deepEqual(usageChunk.usage, { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 });
  assert.ok(frames.indexOf(finishChunk) < frames.indexOf(usageChunk), 'finish chunk before usage chunk');
});

test('task2: createOpenAIChatSink non-stream shape, content:null with tools, error and streamError', () => {
  const res1 = fakeRes();
  const sink1 = createOpenAIChatSink(res1, { request: { stream: false, model: 'm' } });
  sink1.finish({
    blocks: [
      { type: 'thinking', thinking: 'why' },
      { type: 'text', text: 'hello' },
      { type: 'tool_use', id: 'call_1', name: 'f', input: { a: 1 } },
    ],
    stopReason: 'tool_use',
    usage: { inputTokens: 2, outputTokens: 3 },
  });
  assert.equal(res1.statusCode, 200);
  const body = JSON.parse(res1.text());
  assert.equal(body.object, 'chat.completion');
  assert.match(body.id, /^chatcmpl-/);
  assert.equal(typeof body.created, 'number');
  assert.equal(body.model, 'm');
  assert.equal(body.choices[0].index, 0);
  assert.equal(body.choices[0].message.role, 'assistant');
  assert.equal(body.choices[0].message.content, 'hello');
  assert.equal(body.choices[0].message.reasoning_content, 'why');
  assert.equal(body.choices[0].message.tool_calls.length, 1);
  assert.equal(body.choices[0].message.tool_calls[0].id, 'call_1');
  assert.equal(body.choices[0].message.tool_calls[0].function.name, 'f');
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  assert.deepEqual(body.usage, { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });

  const res2 = fakeRes();
  const sink2 = createOpenAIChatSink(res2, { request: { stream: false, model: 'm' } });
  sink2.finish({
    blocks: [{ type: 'tool_use', id: 'call_9', name: 'g', input: {} }],
    stopReason: 'tool_use',
    usage: { inputTokens: 1, outputTokens: 1 },
  });
  const body2 = JSON.parse(res2.text());
  assert.equal(body2.choices[0].message.content, null, 'tool_calls without text yields content:null');
  assert.equal(typeof body2.choices[0].message.reasoning_content, 'string', 'reasoning_content always string');

  const errRes = fakeRes();
  const errSink = createOpenAIChatSink(errRes, { request: { stream: false, model: 'm' } });
  errSink.error(400, { message: 'bad', type: 'invalid_request_error', param: 'messages', code: 'bad_req' });
  assert.equal(errRes.statusCode, 400);
  assert.deepEqual(JSON.parse(errRes.text()), {
    error: { message: 'bad', type: 'invalid_request_error', param: 'messages', code: 'bad_req' },
  });

  const sres = fakeRes();
  const ssink = createOpenAIChatSink(sres, { request: { stream: true, model: 'm' } });
  ssink.start();
  ssink.text('partial');
  ssink.streamError('upstream died');
  const sresText = sres.text();
  assert.ok(sresText.includes('"error"'), 'streamError writes error data frame');
  assert.ok(sresText.trimEnd().endsWith('data: [DONE]'), 'streamError terminates with [DONE]');
  assert.equal(sres.writableEnded, true);
  assert.ok(sresText.split('\n\n').filter(Boolean).some((f) => /"error"/.test(f)), 'error frame present');

  const eres = fakeRes();
  const esink = createOpenAIChatSink(eres, { request: { stream: true, model: 'm' } });
  esink.start();
  esink.streamErrorEvent({ message: 'bad midstream', type: 'invalid_request_error', code: 'x' });
  const etext = eres.text();
  assert.ok(etext.includes('bad midstream') && etext.trimEnd().endsWith('data: [DONE]'));
  assert.equal(eres.writableEnded, true);
});

test('task2 seam: POST /v1/chat/completions returns OpenAI auth/validation/502 shapes and records usage', async () => {
  const srv = await startServer();
  try {
    const post = (body, key = API_KEY) => req(`${srv.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
      body: JSON.stringify(body),
    });

    const noKey = await post({ model: 'm-chat', messages: [{ role: 'user', content: 'hi' }] }, null);
    assert.equal(noKey.status, 401);
    assert.equal(noKey.json?.error?.type, 'invalid_request_error');
    assert.equal(noKey.json?.error?.code, 'invalid_api_key');
    assert.equal(typeof noKey.json?.error?.message, 'string');
    assert.equal(Object.prototype.hasOwnProperty.call(noKey.json.error, 'param'), true);
    assert.equal(noKey.json.error.param, null);

    const unknown = await post({ model: 'm-chat', messages: [{ role: 'user', content: 'hi' }], bogus_param: true });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json?.error?.code, 'unsupported_parameter');
    assert.equal(unknown.json?.error?.param, 'bogus_param');
    assert.equal(typeof unknown.json?.error?.message, 'string');
    assert.equal(typeof unknown.json?.error?.type, 'string');
    assert.equal(unknown.json?.type, undefined, 'OpenAI error shape has no Anthropic top-level type');

    const badN = await post({ model: 'm-chat', messages: [{ role: 'user', content: 'hi' }], n: 2 });
    assert.equal(badN.status, 400);
    assert.equal(badN.json?.error?.param, 'n');

    const img = await post({
      model: 'm-chat',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }],
    });
    assert.equal(img.status, 502, 'M3: 合法 image_url 走通道（隔离未登录为 502 而非 400）');

    const imgBad = await post({
      model: 'm-chat',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'ftp://x/a.png' } }] }],
    });
    assert.equal(imgBad.status, 400);
    assert.match(String(imgBad.json?.error?.param || ''), /image_url/);
    assert.match(imgBad.json?.error?.message || '', /图片/);

    const okPayload = await post({ model: 'm-chat', messages: [{ role: 'user', content: 'hello' }] });
    assert.equal(okPayload.status, 502, 'isolated unlogged request must fall back to 502');
    assert.equal(okPayload.json?.error?.type, 'server_error');
    assert.equal(okPayload.json?.error?.param, null);
    assert.equal(Object.prototype.hasOwnProperty.call(okPayload.json.error, 'code'), true);
    assert.ok(okPayload.json.error.code === null || typeof okPayload.json.error.code === 'string');
    assert.equal(typeof okPayload.json?.error?.message, 'string');

    const usage = await req(`${srv.base}/admin/usage?days=7`, { headers: { 'x-api-key': API_KEY } });
    assert.equal(usage.status, 200);
    assert.ok(usage.json.total >= 1 && usage.json.errors >= 1, 'usage ledger records failed chat request');
    const usageDir = path.join(srv.dataDir, 'usage');
    const files = fs.readdirSync(usageDir).filter((f) => /^doubao-usage-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
    const records = [];
    for (const f of files) {
      for (const line of fs.readFileSync(path.join(usageDir, f), 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch {}
      }
    }
    const rec = records.find((x) => x.model === 'm-chat' && x.status === 502);
    assert.ok(rec, 'chat completions 502 usage record exists');
    for (const k of USAGE_KEYS) assert.ok(Object.prototype.hasOwnProperty.call(rec, k), `usage record missing ${k}`);
    assert.equal(rec.ok, false);
    assert.equal(rec.status, 502);
    assert.ok(['chat', 'acp'].includes(rec.channel), `usage channel=${rec.channel}`);
  } finally {
    await srv.stop();
  }
});

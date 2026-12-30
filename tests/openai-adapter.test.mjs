import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { anthropicToOpenAI, openAIToAnthropic } from '../lib/openai-adapter.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

test('anthropicToOpenAI: system + messages + tools(含 tool_use/tool_result)', () => {
  const o = anthropicToOpenAI({
    model: 'm1', max_tokens: 100, stream: true,
    system: [{ type: 'text', text: '你是助手' }],
    tools: [{ name: 'get_weather', description: 'd', input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'tool', name: 'get_weather' },
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: [{ type: 'text', text: '查一下' }, { type: 'tool_use', id: 'tu1', name: 'get_weather', input: { city: '北京' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '晴' }] }] },
    ],
  }, 'm2');
  assert.equal(o.model, 'm2');
  assert.equal(o.messages[0].role, 'system');
  assert.equal(o.messages[1].content, '你好');
  assert.equal(o.messages[2].role, 'assistant');
  assert.equal(o.messages[2].tool_calls[0].function.name, 'get_weather');
  assert.equal(o.messages[3].role, 'tool');
  assert.equal(o.messages[3].content, '晴');
  assert.equal(o.tools[0].type, 'function');
  assert.deepEqual(o.tool_choice, { type: 'function', function: { name: 'get_weather' } });
  assert.deepEqual(o.stream_options, { include_usage: true });
});

test('openAIToAnthropic: text + reasoning + tool_calls；finish_reason 映射', () => {
  const a = openAIToAnthropic({ id: 'chatcmpl-1', choices: [{ message: { content: 'hi', reasoning_content: '想一下', tool_calls: [{ id: 'c1', function: { name: 'f', arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 11, completion_tokens: 7 } }, 'req-m');
  assert.equal(a.model, 'req-m');
  assert.equal(a.content[0].type, 'thinking');
  assert.equal(a.content[1].text, 'hi');
  assert.equal(a.content[2].type, 'tool_use');
  assert.deepEqual(a.content[2].input, { x: 1 });
  assert.equal(a.stop_reason, 'tool_use');
  assert.deepEqual(a.usage, { input_tokens: 11, output_tokens: 7 });
  const b = openAIToAnthropic({ choices: [{ message: { content: 'x' }, finish_reason: 'length' }] }, 'm');
  assert.equal(b.stop_reason, 'max_tokens');
});

// ---------------- E2E: pool + 假 OpenAI 上游 ----------------
const POOL = path.join(__dirname, '..', 'pool.mjs');
const POOL_PORT = 18795;
const KEY = 'pool-local-key';

function waitHealth(url, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => { try { const r = await fetch(url); if (r.ok) return resolve(); } catch {} if (Date.now() - start > timeoutMs) return reject(new Error('health timeout')); setTimeout(tick, 200); };
    tick();
  });
}

let poolProc, tmpDir, fake, seen = [];

const post = (body) => fetch(`http://127.0.0.1:${POOL_PORT}/v1/messages`, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': KEY }, body: JSON.stringify(body),
});

test('e2e: pool 的 openai 类型 provider（非流式 + 流式）', async () => {
  fake = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let j = {};
      try { j = JSON.parse(raw); } catch {}
      seen.push({ url: req.url, auth: req.headers.authorization, body: j });
      if (j.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '你' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' }, finish_reason: 'stop' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-x', choices: [{ message: { content: '来自方舟' }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 3 } }));
      }
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const fakePort = fake.address().port;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-oai-'));
  const cfg = {
    listen: `127.0.0.1:${POOL_PORT}`, poolApiKey: KEY, defaultRoute: 'ark-route',
    providers: { fake_ark: { type: 'openai', baseUrl: `http://127.0.0.1:${fakePort}/api/v3`, apiKey: 'ark-test-key', model: 'doubao-seed-x' } },
    routes: { 'ark-route': { description: 't', chain: [{ provider: 'fake_ark', model: 'doubao-seed-x' }] } },
  };
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
  poolProc = spawn(process.execPath, [POOL], { env: { ...process.env, CREDIT_HUB_CONFIG: path.join(tmpDir, 'config.json'), CREDIT_HUB_DATA: tmpDir }, stdio: 'ignore', windowsHide: true });
  await waitHealth(`http://127.0.0.1:${POOL_PORT}/health`);

  try {
    // 非流式
    const r = await post({ model: 'ark-route', max_tokens: 32, stream: false, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.content[0].text, '来自方舟');
    assert.equal(j.stop_reason, 'end_turn');
    assert.deepEqual(j.usage, { input_tokens: 8, output_tokens: 3 });
    assert.equal(seen.at(-1).url, '/api/v3/chat/completions');
    assert.equal(seen.at(-1).auth, 'Bearer ark-test-key');
    assert.equal(seen.at(-1).body.model, 'doubao-seed-x');

    // 流式 → Anthropic SSE
    const r2 = await post({ model: 'ark-route', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'hi' }] });
    assert.equal(r2.status, 200);
    assert.match(r2.headers.get('content-type') || '', /text\/event-stream/);
    const txt = await r2.text();
    assert.match(txt, /event: message_start/);
    assert.match(txt, /"text":"你"/);
    assert.match(txt, /"text":"好"/);
    assert.match(txt, /event: message_stop/);
    assert.match(txt, /"output_tokens":2/);
  } finally {
    try { poolProc?.kill(); } catch {}
    try { fake?.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

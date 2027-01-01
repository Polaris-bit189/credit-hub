import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';
import { usageDay } from '../lib/usage.mjs';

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

let app, baseUrl, tmpDir, cfgPath, fakeAnthropic, fakeOpenAI;

function usageRows() {
  const file = path.join(tmpDir, 'usage', `usage-${usageDay(Date.now())}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

before(async () => {
  // 假 Anthropic 上游：回非流式 JSON 或 SSE
  fakeAnthropic = await startFakeUpstream((req, res, body) => {
    const b = JSON.parse(body || '{}');
    if (b.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"m","content":[],"usage":{"input_tokens":3,"output_tokens":0}}}\n\n');
      res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n');
      res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n');
      res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
      res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n');
      res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'hello' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 1 } }));
  });
  // 假 OpenAI 上游：回 OpenAI chat.completion
  fakeOpenAI = await startFakeUpstream((req, res, body) => {
    const b = JSON.parse(body || '{}');
    if (b.stream) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n');
      res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"yo"}}]}\n\n');
      res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
      res.write('data: {"id":"c1","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'oai-m', choices: [{ index: 0, message: { role: 'assistant', content: 'yo' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }));
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-openai-chat-'));
  cfgPath = path.join(tmpDir, 'config.json');
  const cfg = {
    listen: '127.0.0.1:0',
    poolApiKey: 'pool-local-key',
    defaultRoute: 'main',
    providers: {
      anth: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeAnthropic.port}`, apiKey: 'ka', model: 'm' },
      oai: { type: 'openai', baseUrl: `http://127.0.0.1:${fakeOpenAI.port}/v1`, apiKey: 'ko', model: 'oai-m' },
    },
    routes: {
      main: { description: 'main', chain: [{ provider: 'anth', model: 'm' }] },
      'oai-route': { description: 'openai upstream', chain: [{ provider: 'oai', model: 'oai-m' }] },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  for (const f of [fakeAnthropic, fakeOpenAI]) { try { f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const chat = (body) => fetch(`${baseUrl}/v1/chat/completions`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
  body: JSON.stringify(body),
});

test('/v1/chat/completions: OpenAI 请求 → Anthropic 上游 → OpenAI 响应（非流式）', async () => {
  const r = await chat({ model: 'main', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.object, 'chat.completion');
  assert.equal(j.choices[0].message.role, 'assistant');
  assert.equal(j.choices[0].message.content, 'hello');
  assert.equal(j.choices[0].finish_reason, 'stop');
  assert.equal(j.model, 'main');
});

test('/v1/chat/completions: OpenAI 请求 → Anthropic 上游 → OpenAI 流式 chunk', async () => {
  const r = await chat({ model: 'main', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, stream: true });
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /event-stream/);
  const text = await r.text();
  assert.match(text, /chat\.completion\.chunk/);
  assert.match(text, /"content":"hi"/);
  assert.match(text, /\[DONE\]/);
});

test('/v1/chat/completions: OpenAI 兼容上游也能接（流式 + 非流式）', async () => {
  const r1 = await chat({ model: 'oai-route', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 });
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.object, 'chat.completion');
  assert.equal(j1.choices[0].message.content, 'yo');
  assert.equal(j1.model, 'oai-route');
  const r2 = await chat({ model: 'oai-route', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, stream: true });
  assert.equal(r2.status, 200);
  const text = await r2.text();
  assert.match(text, /"content":"yo"/);
  assert.match(text, /\[DONE\]/);
});

test('/v1/chat/completions: 成功请求写入 usage 账本（4 条子路 + 非流式 usage 字段）', async () => {
  const before = usageRows().length;
  // A. OpenAI 上游 + 流式（usage 在流尾 chunk 里）
  let r = await chat({ model: 'oai-route', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, stream: true });
  assert.equal(r.status, 200);
  await r.text();
  // B. OpenAI 上游 + 非流式
  r = await chat({ model: 'oai-route', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 });
  assert.equal(r.status, 200);
  await r.json();
  // C. Anthropic 上游 + 流式（usage 经 message_delta 返回）
  r = await chat({ model: 'main', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16, stream: true });
  assert.equal(r.status, 200);
  await r.text();
  // D. Anthropic 上游 + 非流式
  r = await chat({ model: 'main', messages: [{ role: 'user', content: 'hi' }], max_tokens: 16 });
  assert.equal(r.status, 200);
  await r.json();

  const rows = usageRows().slice(before);
  assert.equal(rows.length, 4, '4 条成功子路各写一行，不再遗漏');
  assert.ok(rows.every((x) => x.ok === true && x.outcome === 'ok' && x.status === 200));
  const b = rows.find((x) => x.route === 'oai-route' && x.stream === false);
  assert.equal(b.provider, 'oai');
  assert.equal(b.model, 'oai-m');
  assert.equal(b.requestedModel, 'oai-route');
  assert.equal(b.inputTokens, 2);
  assert.equal(b.outputTokens, 1);
  assert.equal(b.ttftMs, null);
  const d = rows.find((x) => x.route === 'main' && x.stream === false);
  assert.equal(d.provider, 'anth');
  assert.equal(d.inputTokens, 3);
  assert.equal(d.outputTokens, 1);
  // 流式两路至少记录到输出 token（usage 来自 relay 返回）
  for (const s of rows.filter((x) => x.stream === true)) {
    assert.ok(s.outputTokens >= 1, '流式成功请求应带 outputTokens');
  }
  // Anthropic 流式：message_delta usage（仅 output_tokens）也能写出 outputTokens
  const c = rows.find((x) => x.route === 'main' && x.stream === true);
  assert.equal(c.outputTokens, 1);
  // OpenAI 透传流式：取最后一个带 usage 的 chunk
  const a = rows.find((x) => x.route === 'oai-route' && x.stream === true);
  assert.equal(a.inputTokens, 4);
  assert.equal(a.outputTokens, 2);
});

test('/v1/chat/completions: 鉴权失败 401；messages 为空 400', async () => {
  const r = await fetch(`${baseUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'x' }] }) });
  assert.equal(r.status, 401);
  const r2 = await chat({ model: 'main', messages: [] });
  assert.equal(r2.status, 400);
});

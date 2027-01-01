import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateOpenAIChatRequest, decodeOpenAIChatRequest, createOpenAIChatSink,
  openaiErrorBody, openAIChatUsage,
} from '../doubao-proxy/core/openai-chat.mjs';
import { RequestValidationError } from '../doubao-proxy/core/request.mjs';

function fakeRes() {
  const chunks = [];
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false, headers: {},
    socket: { setNoDelay() {} },
    writeHead(status, headers) { res.statusCode = status; res.headersSent = true; res.headers = headers || {}; },
    setHeader(k, v) { res.headers[k] = v; },
    getHeader(k) { return res.headers[k]; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk != null) chunks.push(String(chunk)); res.writableEnded = true; },
    text() { return chunks.join(''); },
  };
  return res;
}
function expectInvalid(body, paramPart, code) {
  assert.throws(() => validateOpenAIChatRequest(body), (e) => {
    assert.ok(e instanceof RequestValidationError);
    if (paramPart !== undefined) assert.ok(String(e.param).includes(paramPart), `param=${e.param}`);
    if (code !== undefined) assert.equal(e.code, code);
    return true;
  });
}
const validBody = () => ({
  model: 'm1',
  messages: [
    { role: 'system', content: 'SYS' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: '', reasoning_content: '想', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'Bash', arguments: '{"command":"ls"}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
  ],
  tools: [{ type: 'function', function: { name: 'Bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } } }],
  tool_choice: 'auto',
  reasoning_effort: 'high',
  temperature: 0.7,
});

test('openai-chat: 校验通过、未知字段/非法结构 400', () => {
  const b = validBody();
  assert.equal(validateOpenAIChatRequest(b), b);
  expectInvalid({ ...validBody(), bogus: 1 }, 'bogus', 'unsupported_parameter');
  expectInvalid({ ...validBody(), n: 2 }, 'n', 'unsupported_parameter');
  expectInvalid({ ...validBody(), messages: [] }, 'messages');
  expectInvalid({ ...validBody(), messages: [{ role: 'robot', content: 'hi' }] }, 'messages.0.role');
  expectInvalid({ ...validBody(), messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'ftp://x' } }] }] }, 'messages.0.content.0');
  expectInvalid({ ...validBody(), messages: [{ role: 'tool', content: 'x' }] }, 'messages.0.tool_call_id');
  expectInvalid({ ...validBody(), tools: [{ type: 'function', function: { name: 'a b' } }] }, 'tools.0.function.name');
  expectInvalid({ ...validBody(), tool_choice: { type: 'function', function: { name: 'a b' } } }, 'tool_choice');
  expectInvalid({ ...validBody(), max_tokens: 0 }, 'max_tokens');
});

test('openai-chat: decode 规范请求（system/reasoning/tool_calls/tool 历史/tools/effort）', () => {
  const c = decodeOpenAIChatRequest(validBody());
  assert.equal(c.protocol, 'openai-chat');
  assert.equal(c.model, 'm1');
  assert.equal(c.system, 'SYS');
  assert.equal(c.stream, false);
  assert.equal(c.metadata.effort, 'high');
  assert.equal(c.messages.length, 3);
  assert.deepEqual(c.messages[0], { role: 'user', content: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual(c.messages[1].content[0], { type: 'thinking', thinking: '想', signature: '' });
  assert.deepEqual(c.messages[1].content[1], { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } });
  assert.deepEqual(c.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] });
  assert.equal(c.tools[0].name, 'Bash');
  assert.equal(c.tools[0].input_schema.properties.command.type, 'string');
  const img = decodeOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] });
  assert.deepEqual(img.messages[0].content, [{ type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } }]);
});

test('openai-chat: 流式 chunk 序列 + usage + [DONE]', () => {
  const res = fakeRes();
  const sink = createOpenAIChatSink(res, { request: { model: 'm1', stream: true }, includeUsage: true, now: () => 1700000000000 });
  sink.start();
  sink.thinking('想');
  sink.text('你');
  sink.toolUse({ id: 'call_1', name: 'Bash', input: { command: 'ls' } });
  sink.finish({ stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 4 } });
  const out = res.text();
  assert.match(out, /data: \{"id":"chatcmpl-[0-9a-f]+","object":"chat\.completion\.chunk","created":1700000000,"model":"m1","choices":\[\{"index":0,"delta":\{"role":"assistant"\},"finish_reason":null\}\]\}/);
  assert.match(out, /"delta":\{"reasoning_content":"想"/);
  assert.match(out, /"delta":\{"content":"你"/);
  assert.match(out, /"delta":\{"tool_calls":\[\{"index":0,"id":"call_1","type":"function","function":\{"name":"Bash","arguments":"\{\\"command\\":\\"ls\\"\}"/);
  assert.match(out, /"finish_reason":"tool_calls"/);
  assert.match(out, /"choices":\[\],"usage":\{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14\}/);
  assert.ok(out.endsWith('data: [DONE]\n\n'));
  const blocks = out.split('\n\n').filter(Boolean);
  assert.ok(blocks[0].startsWith('data: '));
  assert.ok(JSON.parse(blocks[1].slice(6)).choices[0].delta.reasoning_content === '想');
  assert.equal(res.writableEnded, true);
});

test('openai-chat: 非流式 JSON（usage/tool_calls/reasoning_content）与错误体', () => {
  const res = fakeRes();
  const sink = createOpenAIChatSink(res, { request: { model: 'm1', stream: false } });
  sink.finish({
    blocks: [{ type: 'thinking', thinking: '想' }, { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } }],
    stopReason: 'tool_use', usage: { inputTokens: 8, outputTokens: 3 },
  });
  const j = JSON.parse(res.text());
  assert.equal(j.object, 'chat.completion');
  assert.equal(j.model, 'm1');
  assert.equal(j.choices[0].finish_reason, 'tool_calls');
  assert.equal(j.choices[0].message.role, 'assistant');
  assert.equal(j.choices[0].message.content, null);
  assert.equal(j.choices[0].message.reasoning_content, '想');
  assert.equal(j.choices[0].message.tool_calls[0].function.name, 'Bash');
  assert.deepEqual(j.usage, { prompt_tokens: 8, completion_tokens: 3, total_tokens: 11 });

  const res2 = fakeRes();
  const sink2 = createOpenAIChatSink(res2, { request: { model: 'm1', stream: false } });
  sink2.error(502, { message: 'up', type: 'upstream_error' });
  assert.equal(res2.statusCode, 502);
  assert.deepEqual(JSON.parse(res2.text()), { error: { message: 'up', type: 'server_error', param: null, code: 'upstream_error' } });
  assert.deepEqual(openaiErrorBody({ message: 'bad key', type: 'authentication_error', code: 'invalid_api_key' }).error.type, 'invalid_request_error');
  assert.deepEqual(openAIChatUsage(2, 3), { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
  assert.deepEqual(openAIChatUsage(100, 3, 80), { prompt_tokens: 100, completion_tokens: 3, total_tokens: 103, prompt_tokens_details: { cached_tokens: 80 } });
});

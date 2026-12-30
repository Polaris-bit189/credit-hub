import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateResponsesRequest, decodeResponsesRequest, createResponsesSink, buildResponsesObject,
  canonicalAssistantFromOutput, responsesUsage,
} from '../doubao-proxy/core/responses.mjs';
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
  assert.throws(() => validateResponsesRequest(body), (e) => {
    assert.ok(e instanceof RequestValidationError);
    if (paramPart !== undefined) assert.ok(String(e.param).includes(paramPart), `param=${e.param}`);
    if (code !== undefined) assert.equal(e.code, code);
    return true;
  });
}
function parseSse(out) {
  return out.split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    const event = lines.find((l) => l.startsWith('event: ')).slice(7);
    const data = JSON.parse(lines.find((l) => l.startsWith('data: ')).slice(6));
    return { event, data };
  });
}

test('responses: 校验白名单/未知字段/输入结构/图片拒绝', () => {
  expectInvalid({ model: 'm', input: 'hi', background: true }, 'background', 'unsupported_parameter');
  expectInvalid({ model: 'm', input: '' }, 'input');
  expectInvalid({ model: 'm', input: [] }, 'input');
  expectInvalid({ model: 'm', input: 'hi', store: 'yes' }, 'store');
  expectInvalid({ model: 'm', input: 'hi', stream: 1 }, 'stream');
  expectInvalid({ model: 'm', input: [{ role: 'robot', content: 'hi' }] }, 'input.0');
  expectInvalid({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'ftp://x' }] }] }, 'input.0.content.0');
  expectInvalid({ model: 'm', input: [{ type: 'function_call', call_id: 'c', name: 'Bash' }] }, 'input.0.arguments');
  expectInvalid({ model: 'm', input: [{ type: 'function_call_output', output: 'x' }] }, 'input.0.call_id');
  expectInvalid({ model: 'm', input: 'hi', tools: [{ type: 'function', name: 'a b' }] }, 'tools.0.name');
  expectInvalid({ model: 'm', input: 'hi', max_output_tokens: 0 }, 'max_output_tokens');
  expectInvalid({ model: 'm', input: 'hi', include: ['nope'] }, 'include', 'unsupported_parameter');
});

test('responses: decode 输入（instructions/system/function_call/function_call_output/tools/effort）', () => {
  const c = decodeResponsesRequest({
    model: 'm1', instructions: 'INS',
    input: [
      { role: 'system', content: 'SYS' },
      { role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
      { type: 'function_call', call_id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ],
    tools: [{ type: 'function', name: 'Bash', description: 'run', parameters: { type: 'object', properties: {} } }],
    reasoning: { effort: 'high' }, max_output_tokens: 128, store: false,
  });
  assert.equal(c.protocol, 'openai-responses');
  assert.equal(c.model, 'm1');
  assert.equal(c.system, 'INS\n\nSYS');
  assert.equal(c.metadata.effort, 'high');
  assert.equal(c.max_tokens, 128);
  assert.equal(c.store, false);
  assert.equal(c.messages.length, 3);
  assert.deepEqual(c.messages[0], { role: 'user', content: [{ type: 'text', text: 'hi' }] });
  assert.deepEqual(c.messages[1], { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } }] });
  assert.deepEqual(c.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] });
  assert.equal(c.tools[0].input_schema.type, 'object');
  // 字符串输入 + 空 include 数组通过
  const c2 = decodeResponsesRequest({ model: 'm1', input: '只回复 OK', include: [] });
  assert.deepEqual(c2.messages, [{ role: 'user', content: [{ type: 'text', text: '只回复 OK' }] }]);
  assert.deepEqual(c2.inputItems, [{ type: 'message', role: 'user', content: '只回复 OK' }]);
  const img = decodeResponsesRequest({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/i.png' }] }] });
  assert.deepEqual(img.messages[0].content, [{ type: 'image', source: { type: 'url', url: 'https://example.com/i.png' } }]);
});

test('responses: 流式状态机 response.created → output_item.* → response.completed', () => {
  const res = fakeRes();
  const sink = createResponsesSink(res, { request: { model: 'm1', stream: true, __raw: { instructions: 'INS' } }, now: () => 1700000000000 });
  sink.start();
  sink.thinking('想');
  sink.text('你');
  sink.text('好');
  sink.toolUse({ id: 'call_1', name: 'Bash', input: { command: 'ls' } });
  sink.finish({ stopReason: 'tool_use', usage: { inputTokens: 5, outputTokens: 3 } });
  const evs = parseSse(res.text());
  assert.equal(evs[0].event, 'response.created');
  assert.equal(evs[0].data.type, 'response.created');
  assert.equal(evs[0].data.response.status, 'in_progress');
  assert.equal(evs[1].event, 'response.in_progress');
  const types = evs.map((e) => e.event);
  assert.ok(types.includes('response.output_item.added'));
  assert.ok(types.includes('response.reasoning_text.delta'));
  assert.ok(types.includes('response.output_text.delta'));
  assert.ok(types.includes('response.function_call_arguments.done'));
  assert.ok(types.includes('response.output_item.done'));
  const last = evs[evs.length - 1];
  assert.equal(last.event, 'response.completed');
  assert.equal(last.data.response.status, 'completed');
  assert.equal(last.data.response.object, 'response');
  assert.deepEqual(last.data.response.output.map((i) => i.type), ['reasoning', 'message', 'function_call']);
  assert.equal(last.data.response.output[1].content[0].text, '你好');
  assert.equal(last.data.response.output[2].call_id, 'call_1');
  assert.deepEqual(last.data.response.usage.input_tokens, 5);
  assert.equal(last.data.response.usage.total_tokens, 8);
  assert.equal(last.data.response.instructions, 'INS');
  // sequence_number 连续递增
  assert.deepEqual(evs.map((e) => e.data.sequence_number), evs.map((_, i) => i));
  assert.equal(res.writableEnded, true);
});

test('responses: 非流式对象、buildResponsesObject、canonicalAssistantFromOutput、usage', () => {
  const res = fakeRes();
  const sink = createResponsesSink(res, { request: { model: 'm1', stream: false, __raw: { max_output_tokens: 64 } } });
  sink.finish({ blocks: [{ type: 'text', text: 'hi' }, { type: 'tool_use', id: 'call_1', name: 'Bash', input: { command: 'ls' } }], stopReason: 'tool_use', usage: { inputTokens: 4, outputTokens: 2 } });
  const j = JSON.parse(res.text());
  assert.equal(j.object, 'response');
  assert.equal(j.status, 'completed');
  assert.equal(j.model, 'm1');
  assert.equal(j.output[0].type, 'message');
  assert.equal(j.output[1].type, 'function_call');
  assert.equal(j.usage.input_tokens, 4);
  assert.equal(j.usage.output_tokens, 2);
  assert.equal(j.usage.total_tokens, 6);
  const obj = buildResponsesObject({ model: 'm1', blocks: [{ type: 'thinking', thinking: '想' }], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 }, raw: {} });
  assert.equal(obj.output[0].type, 'reasoning');
  assert.equal(obj.output[0].content[0].text, '想');
  const assistant = canonicalAssistantFromOutput(j.output);
  assert.equal(assistant.role, 'assistant');
  assert.equal(assistant.content[0].type, 'text');
  assert.equal(assistant.content[1].type, 'tool_use');
  assert.equal(assistant.content[1].id, 'call_1');
  assert.deepEqual(responsesUsage({ inputTokens: 1, outputTokens: 2 }).total_tokens, 3);
  // onFinish 可替换 response（非流式）
  const res2 = fakeRes();
  const sink2 = createResponsesSink(res2, {
    request: { model: 'm1', stream: false, __raw: {} },
    onFinish: (r) => ({ ...r, stamped: true }),
  });
  sink2.finish({ blocks: [{ type: 'text', text: 'x' }], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
  assert.equal(JSON.parse(res2.text()).stamped, true);
});

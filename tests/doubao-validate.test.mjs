import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RequestValidationError, validateAnthropicMessages, isIgnoredAnthropicParam,
  ANTHROPIC_SUPPORTED_BLOCKS, IGNORED_ANTHROPIC_PARAMS,
} from '../doubao-proxy/validate.mjs';

const valid = () => ({
  model: 'x',
  max_tokens: 128,
  temperature: 0.7,
  system: 'sys',
  messages: [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '想', signature: '' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ],
  tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: {} } }],
});

function expectInvalid(payload, paramPart) {
  assert.throws(() => validateAnthropicMessages(payload), (e) => {
    assert.ok(e instanceof RequestValidationError);
    assert.equal(e.name, 'RequestValidationError');
    if (paramPart) assert.ok(String(e.param).includes(paramPart), `param=${e.param}`);
    return true;
  });
}

test('validate: 合法请求原样通过；字符串 content 也可', () => {
  const p = valid();
  assert.equal(validateAnthropicMessages(p), p);
  const p2 = { model: 'x', messages: [{ role: 'user', content: 'hello' }] };
  assert.equal(validateAnthropicMessages(p2), p2);
  assert.equal(isIgnoredAnthropicParam('temperature'), true);
  assert.equal(isIgnoredAnthropicParam('tools'), false);
  assert.equal(ANTHROPIC_SUPPORTED_BLOCKS.has('tool_use'), true);
  assert.equal(IGNORED_ANTHROPIC_PARAMS.includes('top_p'), true);
});

test('validate: 顶层与 messages 基本结构', () => {
  expectInvalid(null, '');
  expectInvalid([], '');
  expectInvalid({ model: 1, messages: [] }, 'model');
  expectInvalid({ model: 'x' }, 'messages');
  expectInvalid({ model: 'x', messages: [] }, 'messages');
  expectInvalid({ model: 'x', messages: 'hi' }, 'messages');
  expectInvalid({ model: 'x', stream: 'yes', messages: [{ role: 'user', content: 'hi' }] }, 'stream');
  expectInvalid({ model: 'x', max_tokens: 0, messages: [{ role: 'user', content: 'hi' }] }, 'max_tokens');
  expectInvalid({ model: 'x', system: 123, messages: [{ role: 'user', content: 'hi' }] }, 'system');
});

test('validate: message / block 结构与不支持的类型', () => {
  const base = { model: 'x', messages: [] };
  expectInvalid({ ...base, messages: [null] }, 'messages.0');
  expectInvalid({ ...base, messages: [{ role: 'robot', content: 'hi' }] }, 'messages.0.role');
  expectInvalid({ ...base, messages: [{ role: 'user', content: 123 }] }, 'messages.0.content');
  expectInvalid({ ...base, messages: [{ role: 'user', content: [{ type: 'text', text: 5 }] }] }, 'messages.0.content.0.text');
  expectInvalid({ ...base, messages: [{ role: 'user', content: [{ type: 'audio' }] }] }, 'messages.0.content.0.type');
  expectInvalid({ ...base, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] }, 'messages.0.content.0');
  expectInvalid({ ...base, messages: [{ role: 'user', content: [{ type: 'tool_use', id: 't', input: {} }] }] }, 'messages.0.content.0.name');
  expectInvalid({ ...base, messages: [{ role: 'user', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: 'x' }] }] }, 'messages.0.content.0.input');
  expectInvalid({ ...base, messages: [{ role: 'user', content: [{ type: 'tool_result', content: 'ok' }] }] }, 'messages.0.content.0.tool_use_id');
  const goodImg = { model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x/a.png' } }] }] };
  assert.equal(validateAnthropicMessages(goodImg), goodImg);
  assert.equal(ANTHROPIC_SUPPORTED_BLOCKS.has('image'), true);
});

test('validate: tools 定义', () => {
  const msg = [{ role: 'user', content: 'hi' }];
  expectInvalid({ model: 'x', messages: msg, tools: 'Bash' }, 'tools');
  expectInvalid({ model: 'x', messages: msg, tools: [null] }, 'tools.0');
  expectInvalid({ model: 'x', messages: msg, tools: [{ name: 'Bash', input_schema: 'obj' }] }, 'tools.0.input_schema');
  expectInvalid({ model: 'x', messages: msg, tools: [{ name: '', input_schema: {} }] }, 'tools.0.name');
  expectInvalid({ model: 'x', messages: msg, tools: [{ name: 'a b', input_schema: {} }] }, 'tools.0.name');
});

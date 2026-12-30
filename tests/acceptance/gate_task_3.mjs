// Gate-Cmd: node --test tests/acceptance/gate_task_3.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RequestValidationError,
  ANTHROPIC_SUPPORTED_BLOCKS,
  IGNORED_ANTHROPIC_PARAMS,
  validateAnthropicMessages,
  isIgnoredAnthropicParam,
} from '../../doubao-proxy/validate.mjs';

function validPayload() {
  return {
    model: 'oracle-model',
    max_tokens: 128,
    temperature: 0.2,
    top_p: 0.9,
    top_k: 40,
    stop_sequences: ['STOP'],
    metadata: { user_id: 'u1' },
    service_tier: 'auto',
    frequency_penalty: 0,
    presence_penalty: 0,
    system: 'you are terse',
    tools: [{ name: 'get_weather', description: 'weather', input_schema: { type: 'object', properties: {} } }],
    messages: [
      { role: 'user', content: 'hello' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'hmm', signature: '' },
          { type: 'text', text: 'hi' },
          { type: 'tool_use', id: 'toolu_1', name: 'get_weather', input: { city: 'Beijing' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'toolu_1', content: 'sunny' },
          { type: 'text', text: 'thanks' },
        ],
      },
    ],
  };
}

function isValidationError(expectedParam, { messageRe } = {}) {
  return (e) => {
    if (!(e instanceof RequestValidationError) || !(e instanceof Error)) return false;
    if (e.name !== 'RequestValidationError') return false;
    if (e.param !== expectedParam) return false;
    if (e.code !== 'invalid_request') return false;
    if (typeof e.message !== 'string' || e.message.length === 0) return false;
    if (messageRe && !messageRe.test(e.message)) return false;
    return true;
  };
}

test('validate exports supported block set, frozen ignored params list and helper', () => {
  assert.equal(typeof RequestValidationError, 'function');
  assert.ok(ANTHROPIC_SUPPORTED_BLOCKS instanceof Set);
  assert.deepEqual([...ANTHROPIC_SUPPORTED_BLOCKS].sort(), ['image', 'redacted_thinking', 'text', 'thinking', 'tool_result', 'tool_use']);
  assert.deepEqual(
    [...IGNORED_ANTHROPIC_PARAMS].sort(),
    ['frequency_penalty', 'metadata', 'presence_penalty', 'service_tier', 'stop_sequences', 'temperature', 'top_k', 'top_p'],
  );
  assert.equal(Object.isFrozen(IGNORED_ANTHROPIC_PARAMS), true);
  for (const name of IGNORED_ANTHROPIC_PARAMS) assert.equal(isIgnoredAnthropicParam(name), true);
  assert.equal(isIgnoredAnthropicParam('model'), false);
  assert.equal(isIgnoredAnthropicParam('messages'), false);
  assert.equal(isIgnoredAnthropicParam('tools'), false);
});

test('valid Anthropic payload (including ignored params and supported blocks) is returned as-is', () => {
  const payload = validPayload();
  const out = validateAnthropicMessages(payload);
  assert.equal(out, payload);
});

test('empty or missing messages rejected with param=messages', () => {
  assert.throws(
    () => validateAnthropicMessages({ model: 'x', messages: [] }),
    isValidationError('messages'),
  );
  assert.throws(
    () => validateAnthropicMessages({ model: 'x' }),
    isValidationError('messages'),
  );
});

test('invalid message role uses dot-path param messages.0.role', () => {
  assert.throws(
    () => validateAnthropicMessages({ model: 'x', messages: [{ role: 'bogus', content: 'hi' }] }),
    isValidationError('messages.0.role'),
  );
});

test('unknown content block rejected with dot-path messages.0.content.1.type', () => {
  assert.throws(
    () => validateAnthropicMessages({
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ok' }, { type: 'bogus_block' }] }],
    }),
    isValidationError('messages.0.content.1.type'),
  );
});

test('image block is explicitly rejected as unsupported image input in M1', () => {
  assert.throws(
    () => validateAnthropicMessages({
      model: 'x',
      messages: [{
        role: 'user',
        content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
      }],
    }),
    isValidationError('messages.0.content.0.type', { messageRe: /图片/ }),
  );
  try {
    validateAnthropicMessages({
      model: 'x',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }],
    });
    assert.fail('expected image block rejection');
  } catch (e) {
    assert.match(e.message, /不支持/);
  }
});

test('tool without a name rejected with dot-path tools.0.name', () => {
  assert.throws(
    () => validateAnthropicMessages({
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ input_schema: { type: 'object' } }],
    }),
    isValidationError('tools.0.name'),
  );
});

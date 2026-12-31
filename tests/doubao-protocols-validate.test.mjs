import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validateProtocolRequest, protocolErrorBody, validateOpenAIChatRequest, validateResponsesRequest,
  OPENAI_CHAT_IGNORED_PARAMS, RESPONSES_IGNORED_PARAMS, RequestValidationError,
} from '../doubao-proxy/validate.mjs';

test('protocols validate: validate.mjs 扩协议导出与公共白名单', () => {
  assert.ok(OPENAI_CHAT_IGNORED_PARAMS.includes('temperature'));
  assert.ok(RESPONSES_IGNORED_PARAMS.includes('truncation'));
  const chat = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(validateProtocolRequest('openai-chat', chat), chat);
  assert.equal(validateOpenAIChatRequest(chat), chat);
  const resp = { model: 'm', input: 'hi' };
  assert.equal(validateProtocolRequest('openai-responses', resp), resp);
  assert.equal(validateResponsesRequest(resp), resp);
  assert.equal(validateProtocolRequest('anthropic', { model: 'm', messages: [{ role: 'user', content: 'hi' }] }).model, 'm');
  assert.throws(
    () => validateProtocolRequest('openai-chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }], bogus: 1 }),
    (e) => e instanceof RequestValidationError && e.code === 'unsupported_parameter' && e.param === 'bogus',
  );
  assert.throws(
    () => validateProtocolRequest('openai-responses', { model: 'm', input: 'hi', bogus: 1 }),
    (e) => e instanceof RequestValidationError && e.code === 'unsupported_parameter' && e.param === 'bogus',
  );
  assert.throws(() => validateProtocolRequest('nope', {}), /未知协议/);
});

test('protocols errors: protocolErrorBody Anthropic/OpenAI 形状映射', () => {
  const a = protocolErrorBody('anthropic', 400, { message: 'bad', type: 'invalid_request_error', param: 'messages', code: 'invalid_request' });
  assert.deepEqual(a, { type: 'error', error: { type: 'invalid_request_error', message: 'bad', param: 'messages', code: 'invalid_request' } });
  assert.deepEqual(protocolErrorBody('anthropic', 401, { message: 'no key' }), { type: 'error', error: { type: 'authentication_error', message: 'no key' } });
  const o = protocolErrorBody('openai-chat', 502, { message: 'up', type: 'upstream_error', code: 'upstream_error' });
  assert.deepEqual(o, { error: { message: 'up', type: 'server_error', param: null, code: 'upstream_error' } });
  assert.deepEqual(
    protocolErrorBody('openai-responses', 401, { message: 'no key', type: 'authentication_error', code: 'invalid_api_key' }),
    { error: { message: 'no key', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } },
  );
});

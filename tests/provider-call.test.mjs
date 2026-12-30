import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildProviderRequest, openaiChatPath, upstreamUrl, isOpenAIProvider } from '../lib/provider-call.mjs';

test('openaiChatPath: baseUrl 带 /v1、/v3 只拼 /chat/completions，否则补 /v1/chat/completions', () => {
  assert.equal(openaiChatPath('https://api.example.com/v1'), '/chat/completions');
  assert.equal(openaiChatPath('https://api.example.com/v3/'), '/chat/completions');
  assert.equal(openaiChatPath('https://api.example.com'), '/v1/chat/completions');
  assert.equal(openaiChatPath(''), '/v1/chat/completions');
});

test('upstreamUrl: 去掉 baseUrl 末尾斜杠再拼后缀', () => {
  assert.equal(upstreamUrl({ baseUrl: 'http://127.0.0.1:8791///' }, '/v1/messages'), 'http://127.0.0.1:8791/v1/messages');
});

test('buildProviderRequest: Anthropic 兼容 provider → /v1/messages + upstreamHeaders（透传头 + 账号提示头）', () => {
  const pv = { baseUrl: 'http://127.0.0.1:8791', apiKey: 'k' };
  const body = { model: 'claude-x', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] };
  const spec = buildProviderRequest({
    pv,
    token: 'tok-anthropic',
    body,
    clientReq: { headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'beta-x', 'x-app': 'cli' } },
    accountHint: 'acct-1',
  });
  assert.equal(spec.isOpenAI, false);
  assert.equal(isOpenAIProvider(pv), false);
  assert.equal(spec.url, 'http://127.0.0.1:8791/v1/messages');
  assert.equal(spec.payload, body, '原样透传请求体');
  assert.equal(spec.headers['content-type'], 'application/json');
  assert.equal(spec.headers['anthropic-version'], '2023-06-01');
  assert.equal(spec.headers['anthropic-beta'], 'beta-x');
  assert.equal(spec.headers['x-app'], 'cli');
  assert.equal(spec.headers['x-api-key'], 'tok-anthropic');
  assert.equal(spec.headers.authorization, 'Bearer tok-anthropic');
  assert.equal(spec.headers['x-doubao-account'], 'acct-1');
});

test('buildProviderRequest: 自定义 accountHeader 生效；探活（clientReq 省略、无账号提示）不带账号头', () => {
  const pv = { baseUrl: 'http://127.0.0.1:8791', accountHeader: 'x-custom-account' };
  const spec = buildProviderRequest({ pv, token: 't', body: { model: 'm', messages: [] }, clientReq: { headers: {} } });
  assert.equal(spec.headers['anthropic-version'], '2023-06-01');
  assert.equal(spec.headers['x-custom-account'], undefined);
  assert.equal(spec.headers['x-doubao-account'], undefined);
  const hinted = buildProviderRequest({ pv, token: 't', body: { model: 'm', messages: [] }, accountHint: 'a2' });
  assert.equal(hinted.headers['x-custom-account'], 'a2');
});

test('buildProviderRequest: OpenAI 兼容 provider → chat 路径 + Bearer + extraHeaders + anthropic→openai 转换', () => {
  const pv = { type: 'openai', baseUrl: 'https://api.example.com/v3', apiKey: 'k', extraHeaders: { 'x-extra': '1' } };
  const body = { model: 'claude-x', max_tokens: 8, messages: [{ role: 'user', content: 'hi' }] };
  const spec = buildProviderRequest({ pv, token: 'tok-openai', body });
  assert.equal(spec.isOpenAI, true);
  assert.equal(isOpenAIProvider(pv), true);
  assert.equal(spec.url, 'https://api.example.com/v3/chat/completions');
  assert.equal(spec.headers.authorization, 'Bearer tok-openai');
  assert.equal(spec.headers['x-extra'], '1');
  assert.equal(spec.headers['content-type'], 'application/json');
  assert.equal(spec.payload.model, 'claude-x');
  assert.ok(Array.isArray(spec.payload.messages));
  assert.notEqual(spec.payload, body, 'OpenAI 路径要转换请求体，不能原样透传');
});

test('buildProviderRequest: pv.path 可覆盖 OpenAI chat 路径', () => {
  const pv = { type: 'openai', baseUrl: 'https://api.example.com', path: '/custom/chat' };
  const spec = buildProviderRequest({ pv, token: 't', body: { model: 'm', messages: [{ role: 'user', content: 'hi' }] } });
  assert.equal(spec.url, 'https://api.example.com/custom/chat');
});
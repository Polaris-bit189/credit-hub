import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveRoute, isAdminPath } from '../lib/dispatch.mjs';

test('resolveRoute: 精确 method + path 匹配', () => {
  assert.deepEqual(resolveRoute('POST', '/v1/messages'), { name: 'messages' });
  assert.deepEqual(resolveRoute('POST', '/v1/messages/count_tokens'), { name: 'countTokens' });
  assert.deepEqual(resolveRoute('GET', '/v1/models'), { name: 'models' });
  assert.deepEqual(resolveRoute('GET', '/admin/status'), { name: 'adminStatus' });
  assert.deepEqual(resolveRoute('POST', '/admin/model'), { name: 'adminModel' });
  assert.deepEqual(resolveRoute('GET', '/ui-data'), { name: 'uiData' });
  assert.deepEqual(resolveRoute('GET', '/admin/account/list'), { name: 'accountList' });
  assert.deepEqual(resolveRoute('GET', '/health'), { name: 'health' });
  // 方法不对 → 不匹配
  assert.equal(resolveRoute('GET', '/v1/messages'), null);
  assert.equal(resolveRoute('POST', '/v1/models'), null);
  // /health 与页面不区分方法（沿用旧行为）
  assert.deepEqual(resolveRoute('POST', '/health'), { name: 'health' });
  assert.equal(resolveRoute('GET', '/nope'), null);
});

test('resolveRoute: /admin/account/<action> 前缀路由与 action 参数', () => {
  assert.deepEqual(resolveRoute('POST', '/admin/account/minimax/start'), { name: 'accountAction', params: { action: 'minimax/start' } });
  assert.deepEqual(resolveRoute('POST', '/admin/account/loomy/sms/send'), { name: 'accountAction', params: { action: 'loomy/sms/send' } });
  // 未知 action 仍是 accountAction（handler 回 404）；GET 不匹配
  assert.deepEqual(resolveRoute('POST', '/admin/account/unknown'), { name: 'accountAction', params: { action: 'unknown' } });
  assert.equal(resolveRoute('GET', '/admin/account/unknown'), null);
});

test('resolveRoute: 页面与静态资源', () => {
  assert.deepEqual(resolveRoute('GET', '/'), { name: 'webIndex' });
  assert.deepEqual(resolveRoute('GET', '/ui'), { name: 'webIndex' });
  assert.deepEqual(resolveRoute('GET', '/ui/styles.css'), { name: 'webStyles' });
  assert.deepEqual(resolveRoute('GET', '/ui/app.js'), { name: 'webApp' });
});

test('isAdminPath: /admin/* 与 /ui-data 需要管理面鉴权', () => {
  assert.equal(isAdminPath('/admin/status'), true);
  assert.equal(isAdminPath('/admin/account/list'), true);
  assert.equal(isAdminPath('/ui-data'), true);
  assert.equal(isAdminPath('/admin'), false);
  assert.equal(isAdminPath('/v1/messages'), false);
  assert.equal(isAdminPath('/ui'), false);
  assert.equal(isAdminPath('/health'), false);
});
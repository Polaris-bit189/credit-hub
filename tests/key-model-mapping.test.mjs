import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveModelRoute } from '../lib/model-routing.mjs';

const cfg = {
  defaultRoute: 'pool-main',
  routes: {
    'pool-main': { aliases: ['deepseek'], chain: [{ provider: 'ginka_free', model: 'm1' }] },
    'pool-cheap': { chain: [{ provider: 'minimax', model: 'm2' }] },
    'pool-paid': { chain: [{ provider: 'apikey_1', model: 'm3' }] },
  },
  keyModels: {
    'sk-paid-user': { 'deepseek': 'pool-paid', 'sonnet': 'pool-paid' },
    'sk-free-user': { 'deepseek': 'pool-cheap' },
  },
};

test('resolveModelRoute: 有 keyModels 映射时按 key 落到指定 route', () => {
  const paid = resolveModelRoute(cfg, 'deepseek', { apiKey: 'sk-paid-user' });
  assert.equal(paid.routeName, 'pool-paid');
  assert.equal(paid.matchedBy, 'key');
  const free = resolveModelRoute(cfg, 'deepseek', { apiKey: 'sk-free-user' });
  assert.equal(free.routeName, 'pool-cheap');
  assert.equal(free.matchedBy, 'key');
});

test('resolveModelRoute: 无 key 映射的 key / 无 key 请求走原有解析', () => {
  // 不在 keyModels 里的 key → 正常 alias 解析
  const other = resolveModelRoute(cfg, 'deepseek', { apiKey: 'sk-someone' });
  assert.equal(other.routeName, 'pool-main');
  assert.equal(other.matchedBy, 'alias');
  // 不传 apiKey → 正常 alias 解析
  const noKey = resolveModelRoute(cfg, 'deepseek', {});
  assert.equal(noKey.routeName, 'pool-main');
  assert.equal(noKey.matchedBy, 'alias');
});

test('resolveModelRoute: keyModels 映射到不存在的 route 时忽略，回退原有解析', () => {
  const cfg2 = {
    defaultRoute: 'main',
    routes: { main: { chain: [{ provider: 'p', model: 'real-model' }] } },
    keyModels: { k: { 'some-model': 'no-such-route' } },
  };
  // 映射目标 route 不存在 → 忽略映射，回退到 default
  const r = resolveModelRoute(cfg2, 'some-model', { apiKey: 'k' });
  assert.equal(r.matchedBy, 'default');
  assert.equal(r.routeName, 'main');
});

test('resolveModelRoute: key 映射优先于 route 名本身（同名也按 key 走）', () => {
  const cfg3 = {
    defaultRoute: 'main',
    routes: { main: { chain: [{ provider: 'p', model: 'm' }] }, cheap: { chain: [{ provider: 'q', model: 'm' }] } },
    keyModels: { k: { main: 'cheap' } },
  };
  const r = resolveModelRoute(cfg3, 'main', { apiKey: 'k' });
  assert.equal(r.routeName, 'cheap');
  assert.equal(r.matchedBy, 'key');
});

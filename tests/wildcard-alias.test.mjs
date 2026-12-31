import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wildcardToRegExp, matchWildcard, resolveModelRoute } from '../lib/model-routing.mjs';

const cfg = {
  defaultRoute: 'pool-main',
  routes: {
    'pool-main': {
      aliases: ['deepseek', 'claude-sonnet-*'],
      chain: [{ provider: 'ginka_free', model: 'deepseek-v4.1-flash-1214' }],
    },
    'pool-haiku': {
      aliases: ['claude-haiku-*', 'haiku'],
      chain: [{ provider: 'minimax', model: 'MiniMax-M3.1-Flash' }],
    },
  },
};

test('wildcardToRegExp / matchWildcard: * 模式与精确比较', () => {
  assert.ok(wildcardToRegExp('claude-sonnet-*') instanceof RegExp);
  assert.equal(wildcardToRegExp('exact'), null);
  assert.equal(matchWildcard('claude-sonnet-*', 'claude-sonnet-4-5-20250929'), true);
  assert.equal(matchWildcard('claude-sonnet-*', 'claude-haiku-4-5'), false);
  assert.equal(matchWildcard('claude-*-4-5', 'claude-sonnet-4-5'), true);
  assert.equal(matchWildcard('exact', 'exact'), true);
  assert.equal(matchWildcard('exact', 'exact2'), false);
  // 特殊字符按字面量处理（不当作正则元字符）
  assert.equal(matchWildcard('v4.1-flash-*', 'v4.1-flash-1214'), true);
  assert.equal(matchWildcard('v4.1-flash-*', 'v4x1-flash-1214'), false);
});

test('resolveModelRoute: 精确别名优先于通配', () => {
  const exact = resolveModelRoute(cfg, 'deepseek');
  assert.equal(exact.matchedBy, 'alias');
  assert.equal(exact.routeName, 'pool-main');
  const wild = resolveModelRoute(cfg, 'claude-sonnet-4-5-20250929');
  assert.equal(wild.matchedBy, 'wildcard');
  assert.equal(wild.routeName, 'pool-main');
});

test('resolveModelRoute: 多个通配模式命中时按候选顺序取', () => {
  const r = resolveModelRoute(cfg, 'claude-haiku-4-5-20251001');
  assert.equal(r.matchedBy, 'wildcard');
  assert.equal(r.routeName, 'pool-haiku');
});

test('resolveModelRoute: 通配未命中 → defaultRoute', () => {
  const r = resolveModelRoute(cfg, 'claude-opus-4');
  assert.equal(r.matchedBy, 'default');
  assert.equal(r.routeName, 'pool-main');
});

test('resolveModelRoute: 通配命中带 skip 时优先挑没被跳过的', () => {
  const cfg2 = {
    defaultRoute: 'a',
    routes: {
      a: { aliases: ['claude-sonnet-*'], chain: [{ provider: 'p1', model: 'm' }] },
      b: { aliases: ['claude-sonnet-*'], chain: [{ provider: 'p2', model: 'm' }] },
    },
  };
  const r = resolveModelRoute(cfg2, 'claude-sonnet-4-5', { skip: { a: 'cooldown' } });
  assert.equal(r.routeName, 'b');
  assert.equal(r.matchedBy, 'wildcard');
});

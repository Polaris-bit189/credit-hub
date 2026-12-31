import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeAliases, buildModelIndex, resolveModelRoute, listModelEntries } from '../lib/model-routing.mjs';

const cfg = {
  defaultRoute: 'pool-main',
  routes: {
    'pool-main': {
      description: '主力',
      aliases: ['deepseek', 'main'],
      chain: [
        { provider: 'ginka_free', model: 'deepseek-v4.1-flash-1214' },
        { provider: 'loomy', model: 'deepseek-v4.1-flash-1214' },
        { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
      ],
    },
    'pool-fast': { description: '快速', chain: [{ provider: 'workbuddy', model: 'deepseek-v4.1-flash' }] },
    'pool-minimax': { description: 'MiniMax 专用', chain: [{ provider: 'minimax', model: 'MiniMax-M3.1-Flash' }] },
  },
};

test('routeAliases: 显式 aliases + 链上模型名，去重保序', () => {
  assert.deepEqual(routeAliases(cfg.routes['pool-main']), ['deepseek', 'main', 'deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash']);
  assert.deepEqual(routeAliases({ chain: [] }), []);
  assert.deepEqual(routeAliases(null), []);
});

test('resolveModelRoute: route 名直接命中（旧行为不变）', () => {
  const r = resolveModelRoute(cfg, 'pool-main');
  assert.equal(r.routeName, 'pool-main');
  assert.equal(r.matchedBy, 'route');
});

test('resolveModelRoute: 显式别名命中', () => {
  const r = resolveModelRoute(cfg, 'deepseek');
  assert.equal(r.routeName, 'pool-main');
  assert.equal(r.matchedBy, 'alias');
});

test('resolveModelRoute: 链上模型名命中（多个 route 时挑链更长的）', () => {
  // deepseek-v4.1-flash 同时出现在 pool-main(3 条) 和 pool-fast(1 条) → 选 pool-main
  const r = resolveModelRoute(cfg, 'deepseek-v4.1-flash');
  assert.equal(r.routeName, 'pool-main');
  assert.equal(r.matchedBy, 'alias');
  assert.deepEqual(r.candidates, ['pool-main', 'pool-fast']);
  // 只出现在一条链上的模型名
  const m = resolveModelRoute(cfg, 'MiniMax-M3.1-Flash');
  assert.equal(m.routeName, 'pool-minimax');
});

test('resolveModelRoute: 未知 model → defaultRoute', () => {
  const r = resolveModelRoute(cfg, 'no-such-model');
  assert.equal(r.routeName, 'pool-main');
  assert.equal(r.matchedBy, 'default');
  assert.equal(resolveModelRoute(cfg, '').routeName, 'pool-main');
});

test('resolveModelRoute: 候选里带 skip 时优先挑没被跳过的', () => {
  const r = resolveModelRoute(cfg, 'deepseek-v4.1-flash', { skip: { 'pool-main': 'cooldown' } });
  assert.equal(r.routeName, 'pool-fast');
});

test('buildModelIndex: byName 覆盖所有 route，byAlias 不含 route 名本身', () => {
  const idx = buildModelIndex(cfg);
  assert.deepEqual(Object.keys(idx.byName), ['pool-main', 'pool-fast', 'pool-minimax']);
  assert.equal(idx.byAlias['pool-main'], undefined);
  assert.ok(idx.byAlias['deepseek-v4.1-flash'].includes('pool-main'));
  assert.ok(idx.byAlias['deepseek-v4.1-flash'].includes('pool-fast'));
});

test('listModelEntries: route 条目 + 别名条目，别名带 route 指向', () => {
  const entries = listModelEntries(cfg);
  const ids = entries.map((e) => e.id);
  assert.ok(ids.includes('pool-main'));
  assert.ok(ids.includes('deepseek'));
  assert.ok(ids.includes('deepseek-v4.1-flash'));
  const alias = entries.find((e) => e.id === 'deepseek-v4.1-flash');
  assert.equal(alias.owned_by, 'credit-hub-alias');
  assert.equal(alias.route, 'pool-main');
  // route 名条目仍在
  const main = entries.find((e) => e.id === 'pool-main');
  assert.equal(main.owned_by, 'credit-hub');
});

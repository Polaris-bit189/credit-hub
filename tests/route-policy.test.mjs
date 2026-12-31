import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeStrategy, applyRouteStrategy } from '../lib/route-policy.mjs';
import { planAttempts } from '../lib/failover.mjs';

const chain = [
  { provider: 'ginka_free', model: 'm1' },
  { provider: 'loomy', model: 'm2' },
  { provider: 'minimax', model: 'm3' },
  { provider: 'workbuddy', model: 'm4' },
  { provider: 'doubao', model: 'm5' },
  { provider: 'apikey_1', model: 'm6' },
];

const cfg = {
  providers: {
    ginka_free: { apiKey: 'k1', tier: 'free' },
    loomy: { apiKey: 'k2', accountsKind: 'loomy' },
    minimax: { apiKey: 'k3', accountsKind: 'minimax' },
    workbuddy: { apiKey: 'k4' },
    doubao: { apiKey: 'k5' },
    apikey_1: { apiKey: 'k6', placeholder: true, costRank: 1, baseUrl: 'https://x', model: 'm6' },
    apikey_2: { apiKey: 'k7', placeholder: true, costRank: 2, baseUrl: 'https://x', model: 'm7' },
  },
  routes: {
    ordered: { chain },
    'free-first': { chain, strategy: 'free-first' },
    cheapest: { chain, strategy: 'cheapest' },
    smart: { chain, strategy: 'smart' },
    rr: { chain, strategy: 'round-robin' },
    bad: { chain, strategy: 'nonsense' },
  },
};

test('normalizeStrategy: 别名归一化，未知回落 ordered', () => {
  assert.equal(normalizeStrategy(''), 'ordered');
  assert.equal(normalizeStrategy(undefined), 'ordered');
  assert.equal(normalizeStrategy('freefirst'), 'free-first');
  assert.equal(normalizeStrategy('RR'), 'round-robin');
  assert.equal(normalizeStrategy('smart'), 'smart');
  assert.equal(normalizeStrategy('nonsense'), 'ordered');
});

test('applyRouteStrategy: ordered 原样返回', () => {
  const out = applyRouteStrategy(chain, cfg, { strategy: 'ordered' });
  assert.deepEqual(out.map((e) => e.provider), ['ginka_free', 'loomy', 'minimax', 'workbuddy', 'doubao', 'apikey_1']);
});

test('applyRouteStrategy: free-first 把免费/账号池类排前面，付费兜底排后面', () => {
  const out = applyRouteStrategy(chain, cfg, { strategy: 'free-first' });
  const names = out.map((e) => e.provider);
  // 免费/额度类：ginka_free(tier=free)、loomy、minimax(accountsKind) 在前，workbuddy/doubao/apikey_1 在后
  assert.equal(names[0], 'ginka_free');
  assert.ok(names.indexOf('loomy') < names.indexOf('workbuddy'));
  assert.ok(names.indexOf('minimax') < names.indexOf('workbuddy'));
  assert.ok(names.indexOf('apikey_1') > names.indexOf('workbuddy'));
  // 顺序稳定：同组内保持原链序
  assert.deepEqual(names.filter((n) => ['ginka_free', 'loomy', 'minimax'].includes(n)), ['ginka_free', 'loomy', 'minimax']);
});

test('applyRouteStrategy: cheapest 按 costRank 升序（未配的排后面）', () => {
  const out = applyRouteStrategy(chain, cfg, { strategy: 'cheapest' });
  const names = out.map((e) => e.provider);
  // 只有 apikey_1(costRank=1) 有 rank，其余默认 100 → apikey_1 排最前
  assert.equal(names[0], 'apikey_1');
  assert.deepEqual(names.slice(1), ['ginka_free', 'loomy', 'minimax', 'workbuddy', 'doubao']);
});

test('applyRouteStrategy: smart 按余额升序，无余额信息的排后面', () => {
  const out = applyRouteStrategy(chain, cfg, {
    strategy: 'smart',
    ctx: { balance: (name) => ({ ginka_free: 900, loomy: 100, minimax: 300 }[name] ?? null) },
  });
  const names = out.map((e) => e.provider);
  // loomy(100) < minimax(300) < ginka_free(900)，其余无余额排后面保持原序
  assert.deepEqual(names.slice(0, 3), ['loomy', 'minimax', 'ginka_free']);
  assert.deepEqual(names.slice(3), ['workbuddy', 'doubao', 'apikey_1']);
});

test('applyRouteStrategy: round-robin 按 rr 轮转起点', () => {
  const a = applyRouteStrategy(chain, cfg, { strategy: 'round-robin', ctx: { rr: 0 } });
  assert.deepEqual(a.map((e) => e.provider), chain.map((e) => e.provider));
  const b = applyRouteStrategy(chain, cfg, { strategy: 'round-robin', ctx: { rr: 2 } });
  assert.equal(b[0].provider, 'minimax');
  assert.equal(b[b.length - 1].provider, 'loomy');
});

test('applyRouteStrategy: 未知策略 fail-open 回原序', () => {
  const out = applyRouteStrategy(chain, cfg, { strategy: 'nonsense' });
  assert.deepEqual(out.map((e) => e.provider), chain.map((e) => e.provider));
  // 非法入参也不抛
  assert.deepEqual(applyRouteStrategy(null, cfg, {}), []);
});

test('planAttempts: strategy 只重排 attempts，不改变跳过判定', () => {
  // loomy 冷却 → 被 skip；其余可用；free-first 下 ginka_free 仍第一
  const p = planAttempts(cfg, 'free-first', { cooldownUntil: (p) => (p === 'loomy' ? Date.now() + 1000 : null) });
  assert.equal(p.attempts[0].provider, 'ginka_free');
  assert.ok(!p.attempts.some((e) => e.provider === 'loomy'));
  // 默认 ordered 与旧行为一致
  const q = planAttempts(cfg, 'ordered', { cooldownUntil: () => null });
  assert.deepEqual(q.attempts.map((e) => e.provider), chain.map((e) => e.provider));
  // 无 strategy 的 route 不重排
  const r = planAttempts({ providers: cfg.providers, routes: { plain: { chain } } }, 'plain', { cooldownUntil: () => null });
  assert.deepEqual(r.attempts.map((e) => e.provider), chain.map((e) => e.provider));
});

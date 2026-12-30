import { test } from 'node:test';
import assert from 'node:assert/strict';

import { applyConfigAction, actionFromLegacyBody, ConfigActionError, safeString } from '../lib/config-actions.mjs';

function baseCfg() {
  return {
    defaultRoute: 'pool-main',
    providers: {
      ginka_free: { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey: 'sk-1', model: 'm1' },
      workbuddy: { type: 'anthropic', baseUrl: 'http://127.0.0.1:3088', apiKey: 'sk-2', model: 'm2' },
    },
    routes: {
      'pool-main': {
        chain: [
          { provider: 'ginka_free', model: 'm1', window: ['08:30', '23:00'] },
          { provider: 'workbuddy', model: 'm2' },
        ],
      },
    },
  };
}

test('safeString: 长度 / 空串 / 控制字符', () => {
  assert.equal(safeString('abc', { field: 'x' }), 'abc');
  assert.throws(() => safeString('', { field: 'x' }), ConfigActionError);
  assert.throws(() => safeString('a\nb', { field: 'x' }), ConfigActionError);
  assert.throws(() => safeString('a\x00b', { field: 'x' }), ConfigActionError);
  assert.throws(() => safeString('x'.repeat(121), { field: 'x' }), ConfigActionError);
});

test('set_provider_model：改 provider 模型并同步所有 route 条目', () => {
  const cfg = baseCfg();
  const { draft, updated } = applyConfigAction(cfg, { type: 'set_provider_model', provider: 'ginka_free', model: 'm9' });
  assert.equal(draft.providers.ginka_free.model, 'm9');
  assert.equal(draft.routes['pool-main'].chain[0].model, 'm9');
  assert.match(updated, /ginka_free -> m9/);
  // 不修改原 cfg
  assert.equal(cfg.providers.ginka_free.model, 'm1');
});

test('set_provider_model：未知 provider → 404', () => {
  assert.throws(() => applyConfigAction(baseCfg(), { type: 'set_provider_model', provider: 'ghost', model: 'x' }),
    (e) => e instanceof ConfigActionError && e.status === 404);
});

test('set_provider_api_key：默认拒绝，allowApiKey 才放行', () => {
  const cfg = baseCfg();
  assert.throws(() => applyConfigAction(cfg, { type: 'set_provider_api_key', provider: 'ginka_free', apiKey: 'sk-new' }),
    (e) => e instanceof ConfigActionError && e.status === 403);
  const { draft } = applyConfigAction(cfg, { type: 'set_provider_api_key', provider: 'ginka_free', apiKey: 'sk-new' }, { allowApiKey: true });
  assert.equal(draft.providers.ginka_free.apiKey, 'sk-new');
});

test('set_route_chain：归一化、保留原 window、不重复 provider', () => {
  const cfg = baseCfg();
  const { draft } = applyConfigAction(cfg, {
    type: 'set_route_chain', route: 'pool-main',
    chain: [{ provider: 'workbuddy' }, { provider: 'ginka_free' }],
  });
  const chain = draft.routes['pool-main'].chain;
  assert.deepEqual(chain.map((e) => e.provider), ['workbuddy', 'ginka_free']);
  assert.deepEqual(chain[1].window, ['08:30', '23:00']); // 保留原窗口
  assert.equal(chain[1].model, 'm1'); // 沿用原条目 model
});

test('set_route_chain：空链 / 超长 / 未知 provider / 重复 provider / 未知字段', () => {
  const cfg = baseCfg();
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'pool-main', chain: [] }), ConfigActionError);
  const tooLong = Array.from({ length: 9 }, (_, i) => ({ provider: i % 2 === 0 ? 'ginka_free' : 'workbuddy' }));
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'pool-main', chain: tooLong }), ConfigActionError);
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'pool-main', chain: [{ provider: 'ghost' }] }), ConfigActionError);
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'pool-main', chain: [{ provider: 'ginka_free' }, { provider: 'ginka_free' }] }), ConfigActionError);
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'pool-main', chain: [{ provider: 'ginka_free', window: ['1', '2'] }] }), ConfigActionError);
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'ghost', chain: [{ provider: 'ginka_free' }] }),
    (e) => e instanceof ConfigActionError && e.status === 404);
});

test('未知动作类型 / 原型污染键 拒绝', () => {
  const cfg = baseCfg();
  assert.throws(() => applyConfigAction(cfg, { type: 'rm_everything' }), ConfigActionError);
  assert.throws(() => applyConfigAction(cfg, { __proto__: { polluted: true }, type: 'set_provider_model', provider: 'ginka_free', model: 'm' }), ConfigActionError);
  assert.throws(() => applyConfigAction(cfg, { type: 'set_route_chain', route: 'pool-main', chain: [{ provider: 'ginka_free', constructor: 1 }] }), ConfigActionError);
});

test('actionFromLegacyBody：三种旧形态映射', () => {
  assert.deepEqual(actionFromLegacyBody({ provider: 'ginka_free', apiKey: 'sk' }), { type: 'set_provider_api_key', provider: 'ginka_free', apiKey: 'sk' });
  assert.deepEqual(actionFromLegacyBody({ provider: 'ginka_free', model: 'm' }), { type: 'set_provider_model', provider: 'ginka_free', model: 'm' });
  assert.deepEqual(actionFromLegacyBody({ route: 'pool-main', chain: [] }), { type: 'set_route_chain', route: 'pool-main', chain: [] });
  assert.equal(actionFromLegacyBody({ nothing: 1 }), null);
});

test('applyConfigAction：set_default_route 切换默认路由，不改 chain 也不改原 config', async () => {
  const m = await import('../lib/config-actions.mjs');
  const cfg = {
    poolApiKey: 'pool-local-key',
    defaultRoute: 'pool-main',
    providers: { a: { type: 'anthropic', baseUrl: 'https://a.example', apiKey: 'sk-1', model: 'm1' }, b: { type: 'anthropic', baseUrl: 'https://b.example', apiKey: 'sk-2', model: 'm2' } },
    routes: { 'pool-main': { chain: [{ provider: 'a', model: 'm1' }] }, 'pool-fast': { chain: [{ provider: 'b', model: 'm2' }] } },
  };
  const { draft, updated } = m.applyConfigAction(cfg, { type: 'set_default_route', route: 'pool-fast' });
  assert.equal(draft.defaultRoute, 'pool-fast');
  assert.deepEqual(draft.routes, cfg.routes);
  assert.equal(cfg.defaultRoute, 'pool-main');
  assert.match(updated, /pool-fast/);
  assert.throws(() => m.applyConfigAction(cfg, { type: 'set_default_route', route: 'ghost' }), /unknown route/);
});

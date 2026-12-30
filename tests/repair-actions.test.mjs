import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  validateAction, validatePlan, createStateExecutor,
  STATE_ACTION_TYPES, CONFIG_ACTION_TYPES, MAX_STATE_ACTIONS_PER_PLAN, MAX_CONFIG_PROPOSALS_PER_PLAN, describeAllowedActions,
} from '../lib/repair-actions.mjs';

function cfg() {
  return {
    defaultRoute: 'pool-main',
    providers: {
      ginka_free: { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey: 'sk-1', model: 'm1', window: null },
      workbuddy: { type: 'anthropic', baseUrl: 'http://127.0.0.1:3088', apiKey: 'sk-2', model: 'm2' },
      minimax: { type: 'anthropic', baseUrl: 'https://agent.minimax.cn', accountsKind: 'minimax', model: 'm3' },
    },
    routes: { 'pool-main': { chain: [{ provider: 'ginka_free', model: 'm1' }, { provider: 'workbuddy', model: 'm2' }] } },
  };
}

const ORIGINS = ['http://127.0.0.1:3088', 'http://127.0.0.1:8791'];

// ---------------------------------------------------------------------------
// 白名单
// ---------------------------------------------------------------------------
test('describeAllowedActions：暴露全部白名单动作且不含 apiKey 动作', () => {
  const types = describeAllowedActions().map((a) => a.type);
  assert.deepEqual(types, [...STATE_ACTION_TYPES, ...CONFIG_ACTION_TYPES]);
  assert.ok(!types.includes('set_provider_api_key'));
});

// ---------------------------------------------------------------------------
// validateAction：状态类
// ---------------------------------------------------------------------------
test('clear_cooldown / clear_exhausted：provider 必须存在；耗尽动作只接受当日耗尽型 provider', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'clear_cooldown', provider: 'ginka_free' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'clear_cooldown', provider: 'ghost' }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'clear_exhausted', provider: 'ginka_free' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'clear_exhausted', provider: 'workbuddy' }, c, { downstreamOrigins: ORIGINS }).ok, false,
    'workbuddy 不是当日耗尽型');
});

test('refresh_tokens：只接受 minimax 账号池，或缺省（不指定）', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'refresh_tokens' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'refresh_tokens', provider: 'minimax' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'refresh_tokens', provider: 'workbuddy' }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'refresh_tokens', provider: 'ghost' }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

test('restart_downstream：origin 必须在白名单里', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'restart_downstream', origin: 'http://127.0.0.1:3088' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'restart_downstream', origin: 'http://127.0.0.1:18318' }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'restart_downstream', origin: 'http://evil.example' }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

test('run_checkin：无参', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'run_checkin' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'run_checkin', provider: 'ginka_free' }, c, { downstreamOrigins: ORIGINS }).ok, true);
});

test('set_provider_api_key 明确拒绝（无论怎样）', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'set_provider_api_key', provider: 'ginka_free', apiKey: 'sk' }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

test('未知动作类型拒绝', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'rm_all' }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'clear_cooldown', provider: 'ginka_free\nrm -rf /' }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

// ---------------------------------------------------------------------------
// validateAction：配置类（试跑校验）
// ---------------------------------------------------------------------------
test('set_provider_model：试跑通过 / 未知 provider / 模型过长拒绝', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'set_provider_model', provider: 'ginka_free', model: 'm9' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'set_provider_model', provider: 'ghost', model: 'm' }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'set_provider_model', provider: 'ginka_free', model: 'm'.repeat(121) }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

test('set_route_chain：合法通过、空链拒绝、未知 route 拒绝', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'set_route_chain', route: 'pool-main', chain: [{ provider: 'workbuddy' }] }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'set_route_chain', route: 'pool-main', chain: [] }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'set_route_chain', route: 'ghost', chain: [{ provider: 'workbuddy' }] }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

// ---------------------------------------------------------------------------
// validatePlan：分类 + 限额
// ---------------------------------------------------------------------------
test('validatePlan：状态类 / 配置类拆分，不合法进 rejected', () => {
  const c = cfg();
  const plan = validatePlan([
    { type: 'clear_cooldown', provider: 'ginka_free' },
    { type: 'set_provider_model', provider: 'workbuddy', model: 'm9' },
    { type: 'ghost_action' },
    { type: 'set_provider_api_key', provider: 'ginka_free', apiKey: 'sk' },
    { type: 'restart_downstream', origin: 'http://127.0.0.1:9999' },
  ], c, { downstreamOrigins: ORIGINS });
  assert.deepEqual(plan.state.map((a) => a.type), ['clear_cooldown']);
  assert.deepEqual(plan.config.map((a) => a.type), ['set_provider_model']);
  assert.equal(plan.rejected.length, 3);
  assert.equal(plan.rejected[0].action.type, 'ghost_action');
  assert.equal(plan.rejected[1].action.type, 'set_provider_api_key');
  assert.equal(plan.rejected[2].action.type, 'restart_downstream');
  assert.equal(plan.truncated, false);
});

test('validatePlan：状态动作超过上限被拒并记 truncated', () => {
  const c = cfg();
  const many = Array.from({ length: MAX_STATE_ACTIONS_PER_PLAN + 3 }, () => ({ type: 'clear_cooldown', provider: 'ginka_free' }));
  const plan = validatePlan(many, c, { downstreamOrigins: ORIGINS });
  assert.equal(plan.state.length, MAX_STATE_ACTIONS_PER_PLAN);
  assert.equal(plan.rejected.length, 3);
  assert.equal(plan.truncated, true);
});

test('validatePlan：配置提议超过上限被拒并记 truncated', () => {
  const c = cfg();
  const many = Array.from({ length: MAX_CONFIG_PROPOSALS_PER_PLAN + 2 },
    () => ({ type: 'set_provider_model', provider: 'workbuddy', model: 'm' }));
  const plan = validatePlan(many, c, { downstreamOrigins: ORIGINS });
  assert.equal(plan.config.length, MAX_CONFIG_PROPOSALS_PER_PLAN);
  assert.equal(plan.rejected.length, 2);
  assert.equal(plan.truncated, true);
});

// ---------------------------------------------------------------------------
// createStateExecutor：前置校验
// ---------------------------------------------------------------------------
test('executor：clear_cooldown 探活未通过时拒绝执行', async () => {
  const { execute } = createStateExecutor({
    probe: async () => ({ ok: false, detail: 'HTTP 429 busy' }),
    clearCooldown: async () => ({ ok: true, detail: '已清' }),
  });
  const r = await execute({ type: 'clear_cooldown', provider: 'ginka_free' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /探活未通过/);
});

test('executor：clear_cooldown 探活通过时清冷却', async () => {
  const { execute } = createStateExecutor({
    probe: async () => ({ ok: true, status: 200 }),
    clearCooldown: async (p) => ({ ok: true, detail: `已清 ${p}` }),
  });
  const r = await execute({ type: 'clear_cooldown', provider: 'ginka_free' });
  assert.equal(r.ok, true);
  assert.match(r.detail, /ginka_free/);
});

test('executor：run_checkin 6 小时内已签则跳过', async () => {
  const justNow = new Date().toISOString();
  const { execute } = createStateExecutor({
    lastCheckinAt: () => justNow,
    runCheckin: async () => { throw new Error('不应该被调用'); },
  });
  const r = await execute({ type: 'run_checkin' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /跳过/);
});

test('executor：run_checkin 超过 6 小时则执行', async () => {
  const sixHoursAgo = new Date(Date.now() - 7 * 3600 * 1000).toISOString();
  const { execute } = createStateExecutor({
    lastCheckinAt: () => sixHoursAgo,
    runCheckin: async () => ({ ok: true, detail: '已重跑' }),
  });
  const r = await execute({ type: 'run_checkin' });
  assert.equal(r.ok, true);
});

test('executor：钩子抛错不崩，记为失败', async () => {
  const { execute } = createStateExecutor({
    refreshTokens: async () => { throw new Error('刷新失败'); },
  });
  const r = await execute({ type: 'refresh_tokens', provider: 'minimax' });
  assert.equal(r.ok, false);
  assert.match(r.detail, /刷新失败/);
});

test('clear_account_cooldowns：只接受账号池 provider（accountsKind）', () => {
  const c = cfg();
  assert.equal(validateAction({ type: 'clear_account_cooldowns', provider: 'minimax' }, c, { downstreamOrigins: ORIGINS }).ok, true);
  assert.equal(validateAction({ type: 'clear_account_cooldowns', provider: 'workbuddy' }, c, { downstreamOrigins: ORIGINS }).ok, false);
  assert.equal(validateAction({ type: 'clear_account_cooldowns', provider: 'ghost' }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

test('set_default_route：route 必须存在，校验通过后生成配置类动作', () => {
  const c = cfg();
  c.routes['pool-fast'] = { chain: [{ provider: 'workbuddy', model: 'm2' }] };
  const r = validateAction({ type: 'set_default_route', route: 'pool-fast' }, c, { downstreamOrigins: ORIGINS });
  assert.equal(r.ok, true);
  assert.equal(r.action.type, 'set_default_route');
  assert.equal(validateAction({ type: 'set_default_route', route: 'ghost' }, c, { downstreamOrigins: ORIGINS }).ok, false);
});

test('validatePlan：set_default_route 归入配置类（需批准）', () => {
  const c = cfg();
  c.routes['pool-fast'] = { chain: [{ provider: 'workbuddy', model: 'm2' }] };
  const p = validatePlan([{ type: 'set_default_route', route: 'pool-fast' }, { type: 'clear_account_cooldowns', provider: 'minimax' }], c);
  assert.equal(p.config.length, 1);
  assert.equal(p.state.length, 1);
  assert.equal(p.rejected.length, 0);
});

test('executor：clear_account_cooldowns 不走探活前置校验，直接调用钩子', async () => {
  let probed = false;
  let called = '';
  const { execute } = createStateExecutor({
    probe: async () => { probed = true; return { ok: false }; },
    clearAccountCooldowns: async (p) => { called = p; return { ok: true, detail: '已清除 3 个账号的冷却' }; },
  });
  const r = await execute({ type: 'clear_account_cooldowns', provider: 'loomy' });
  assert.equal(r.ok, true);
  assert.equal(probed, false);
  assert.equal(called, 'loomy');
});

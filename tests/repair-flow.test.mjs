import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRepairWorker } from '../lib/repair-worker.mjs';
import { createRepairStore } from '../lib/repair-store.mjs';
import { applyConfigAction } from '../lib/config-actions.mjs';
import { validatePlan } from '../lib/repair-actions.mjs';

const DAY = '2026-12-30';

function tmpEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-repair-flow-'));
  const configPath = path.join(dir, 'config.json');
  const cfg = {
    poolApiKey: 'pool-local-key',
    defaultRoute: 'pool-main',
    providers: {
      ginka_free: { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey: 'sk-secret-1234', model: 'm1' },
      workbuddy: { type: 'anthropic', baseUrl: 'http://127.0.0.1:3088', apiKey: 'sk-2', model: 'm2' },
      minimax: { type: 'anthropic', baseUrl: 'https://agent.minimax.cn', accountsKind: 'minimax', model: 'm3' },
    },
    routes: { 'pool-main': { chain: [{ provider: 'ginka_free', model: 'm1' }, { provider: 'workbuddy', model: 'm2' }] } },
  };
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  return { dir, configPath, cfg, stateDir };
}

/** 一份带 major 失败的 report */
function reportWithMajor() {
  return {
    day: DAY,
    checks: [
      { id: 'config.credentials', status: 'ok', severity: 'info' },
      { id: 'probe.workbuddy', status: 'fail', severity: 'major', code: 'probe_unreachable', provider: 'workbuddy', detail: 'ECONNREFUSED', httpStatus: 0 },
      { id: 'probe.ginka_free', status: 'ok', severity: 'info' },
    ],
  };
}

/** 构造 worker：LLM 由 fetchImpl 注入，stateExec / applyCfg / recheck 都由测试提供 */
function makeWorker(env, { llmReply, stateOn = false, applied = [], recheckResult = null } = {}) {
  // 与 repairStore 同一个固定时钟：worker.decide() 也按它判过期，否则会拿真实时间把提议判过期
  const now = () => Date.UTC(2026, 11, 30, 1, 0);
  const repairStore = createRepairStore({ stateDir: env.stateDir, configPath: env.configPath, now, quota: { maxDiagnosesPerDay: 10, maxConfigApprovalsPerDay: 10 } });
  const autoCalls = [];
  const worker = createRepairWorker({
    now,
    getCfg: () => JSON.parse(fs.readFileSync(env.configPath, 'utf8')),
    describeRoutes: () => ({ 'pool-main': [{ provider: 'ginka_free', skip: null }] }),
    getRouteUsability: () => ({}),
    readErrors: () => ['e1'],
    llmEnv: () => ({ baseUrl: 'http://127.0.0.1:8799', poolApiKey: 'pool-local-key', internalToken: 'tok', route: 'pool-main' }),
    repairStore,
    now: () => Date.UTC(2026, 11, 30, 1, 0),
    stateExec: {
      probe: async () => ({ ok: stateOn, status: stateOn ? 200 : 429, detail: stateOn ? '' : 'busy' }),
      clearCooldown: async (p) => { autoCalls.push({ type: 'clear_cooldown', provider: p }); return { ok: true, detail: `cleared ${p}` }; },
      clearAccountCooldowns: async (p) => { autoCalls.push({ type: 'clear_account_cooldowns', provider: p }); return { ok: true, detail: `accounts cleared ${p}` }; },
      clearExhausted: async (p) => { autoCalls.push({ type: 'clear_exhausted', provider: p }); return { ok: true, detail: '' }; },
      runCheckin: async () => { autoCalls.push({ type: 'run_checkin' }); return { ok: true, detail: 'checkin' }; },
      refreshTokens: async () => { autoCalls.push({ type: 'refresh_tokens' }); return { ok: true, detail: 'refresh' }; },
      restartDownstream: async (o) => { autoCalls.push({ type: 'restart_downstream', origin: o }); return { ok: true, detail: 'restart' }; },
    },
    applyCfg: async (cfg, { draft }) => {
      applied.push(draft);
      fs.writeFileSync(env.configPath, JSON.stringify(draft, null, 2), 'utf8');
      return { ok: true, detail: 'applied' };
    },
    recheck: async () => recheckResult || [
      { id: 'probe.workbuddy', status: 'ok', severity: 'info' },
      { id: 'probe.ginka_free', status: 'ok', severity: 'info' },
    ],
    llmFetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: 'text', text: llmReply || '' }] }) }),
    log: () => {},
  });
  return { worker, repairStore, autoCalls };
}

// ---------------------------------------------------------------------------
// 不烧 token 的路径
// ---------------------------------------------------------------------------
test('没有 major/blocker 失败 → not_needed，不调 LLM 不记配额', async () => {
  const env = tmpEnv();
  try {
    const { worker, repairStore } = makeWorker(env);
    let called = false;
    const report = { day: DAY, checks: [{ id: 'x', status: 'warn', severity: 'minor' }] };
    const r = await worker.runAfterSelfcheck(report, {});
    assert.equal(r.status, 'not_needed');
    assert.equal(repairStore.loadQuota().diagnoses, 0);
    assert.equal(called, false);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 正常诊断：状态类自动、配置类提议
// ---------------------------------------------------------------------------
test('有 major 故障 → 诊断 → 状态动作执行、配置提议入库、复检更新检查', async () => {
  const env = tmpEnv();
  try {
    const reply = JSON.stringify({
      diagnosis: 'ginka 冷却过期，建议清冷却并换模型',
      confidence: 0.7,
      actions: [
        { type: 'clear_cooldown', provider: 'ginka_free' },
        { type: 'set_provider_model', provider: 'workbuddy', model: 'm9' },
        { type: 'set_provider_api_key', provider: 'workbuddy', apiKey: 'sk-hack' },
      ],
      rationale: '探活可通过',
    });
    const { worker, repairStore, autoCalls } = makeWorker(env, { stateOn: true, llmReply: reply });
    const report = reportWithMajor();
    const r = await worker.runAfterSelfcheck(report, {});
    assert.equal(r.status, 'diagnosed');
    // 状态动作被调用
    assert.deepEqual(autoCalls, [{ type: 'clear_cooldown', provider: 'ginka_free' }]);
    assert.equal(r.autoActions[0].ok, true);
    // 配置提议入库（pending）
    assert.equal(r.proposals.length, 1);
    assert.equal(r.proposals[0].status, 'pending');
    assert.equal(r.proposals[0].action.type, 'set_provider_model');
    // apiKey 动作被拒
    assert.equal(r.rejected.length, 1);
    assert.equal(r.rejected[0].action.type, 'set_provider_api_key');
    // 复检已更新 checks：workbuddy 现在 ok
    const wb = report.checks.find((c) => c.id === 'probe.workbuddy');
    assert.equal(wb.status, 'ok');
    assert.equal(r.rechecked, true);
    // 每次诊断记一次配额
    assert.equal(repairStore.loadQuota().diagnoses, 1);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('LLM 返回非法 JSON → parse_failed，没有动作执行', async () => {
  const env = tmpEnv();
  try {
    const { worker, autoCalls } = makeWorker(env, { llmReply: '我修好了' });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    assert.equal(r.status, 'parse_failed');
    assert.deepEqual(autoCalls, []);
    assert.equal(r.proposals.length, 0);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 指纹去重
// ---------------------------------------------------------------------------
test('同一指纹 6 小时内不重复诊断 → skipped', async () => {
  const env = tmpEnv();
  try {
    const { worker, repairStore } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: 'x', confidence: 0.5, actions: [], rationale: '' }),
    });
    const report = reportWithMajor();
    await worker.runAfterSelfcheck(report, {});
    // 第二次同一指纹（不重新诊断）
    const r2 = await worker.runAfterSelfcheck(report, {});
    assert.equal(r2.status, 'skipped');
    assert.match(r2.reason, /不重复诊断|needs_human/);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 批准 / 拒绝 / 回滚
// ---------------------------------------------------------------------------
test('decide: approve → config 真的写入、备份存在、提议 applied', async () => {
  const env = tmpEnv();
  try {
    const { worker, repairStore } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: '换个模型', confidence: 0.8, actions: [{ type: 'set_provider_model', provider: 'workbuddy', model: 'm9' }] }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    const id = r.proposals[0].id;
    const d = await worker.decide({ id, decision: 'approve' });
    assert.equal(d.ok, true);
    assert.equal(d.status, 'applied');
    const after = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    assert.equal(after.providers.workbuddy.model, 'm9');
    assert.equal(after.routes['pool-main'].chain[1].model, 'm9');
    const p = repairStore.findProposal(id).proposal;
    assert.equal(p.status, 'applied');
    assert.ok(fs.existsSync(p.backupFile));
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('decide: reject 不改配置；已处理再次操作 → 409', async () => {
  const env = tmpEnv();
  try {
    const before = fs.readFileSync(env.configPath, 'utf8');
    const { worker } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: 'd', confidence: 0.5, actions: [{ type: 'set_provider_model', provider: 'workbuddy', model: 'm9' }] }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    const id = r.proposals[0].id;
    const d = await worker.decide({ id, decision: 'reject' });
    assert.equal(d.ok, true);
    assert.equal(d.status, 'rejected');
    assert.equal(fs.readFileSync(env.configPath, 'utf8'), before);
    // 再次操作 → 409
    const d2 = await worker.decide({ id, decision: 'approve' });
    assert.equal(d2.status, 409);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('decide: 配置在提议后被改了 → 409 hash 冲突', async () => {
  const env = tmpEnv();
  try {
    const { worker } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: 'd', confidence: 0.5, actions: [{ type: 'set_provider_model', provider: 'workbuddy', model: 'm9' }] }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    const id = r.proposals[0].id;
    // 模拟用户手改配置
    const cur = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    cur.providers.workbuddy.model = 'm-user';
    fs.writeFileSync(env.configPath, JSON.stringify(cur, null, 2), 'utf8');
    const d = await worker.decide({ id, decision: 'approve' });
    assert.equal(d.ok, false);
    assert.equal(d.status, 409);
    assert.match(d.error, /配置已被修改/);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('rollback: 应用后回滚恢复旧配置', async () => {
  const env = tmpEnv();
  try {
    const before = fs.readFileSync(env.configPath, 'utf8');
    const { worker } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: 'd', confidence: 0.5, actions: [{ type: 'set_provider_model', provider: 'workbuddy', model: 'm9' }] }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    const id = r.proposals[0].id;
    await worker.decide({ id, decision: 'approve' });
    const rb = await worker.rollback({ id });
    assert.equal(rb.ok, true);
    assert.equal(rb.status, 'rolledBack');
    assert.equal(fs.readFileSync(env.configPath, 'utf8'), before);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('status(): pending / applied / quota 摘要', async () => {
  const env = tmpEnv();
  try {
    const { worker } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: 'd', confidence: 0.5, actions: [{ type: 'set_provider_model', provider: 'workbuddy', model: 'm9' }] }),
    });
    await worker.runAfterSelfcheck(reportWithMajor(), {});
    const st = worker.status();
    assert.equal(st.pending.length, 1);
    assert.equal(st.quota.diagnoses, 1);
    assert.equal(st.quota.max, 10);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// enabled / autoExecute 开关
// ---------------------------------------------------------------------------
test('enabled=false：彻底关掉 LLM 自修，不诊断不执行', async () => {
  const env = tmpEnv();
  try {
    // 在 config.json 里加 selfcheck.repair.enabled=false
    const cfg = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    cfg.selfcheck = { repair: { enabled: false } };
    fs.writeFileSync(env.configPath, JSON.stringify(cfg, null, 2), 'utf8');
    const { worker, repairStore, autoCalls } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: 'd', confidence: 0.5, actions: [{ type: 'clear_cooldown', provider: 'ginka_free' }] }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    assert.equal(r.status, 'disabled');
    assert.deepEqual(autoCalls, []);
    assert.equal(repairStore.loadQuota().diagnoses, 0);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('autoExecute=false：状态类动作转成待确认提议，批准后才执行', async () => {
  const env = tmpEnv();
  try {
    const cfg = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    cfg.selfcheck = { repair: { autoExecute: false } };
    fs.writeFileSync(env.configPath, JSON.stringify(cfg, null, 2), 'utf8');
    const { worker, autoCalls } = makeWorker(env, {
      stateOn: true,
      llmReply: JSON.stringify({ diagnosis: '清冷却', confidence: 0.6, actions: [{ type: 'clear_cooldown', provider: 'ginka_free' }] }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    assert.equal(r.status, 'diagnosed');
    assert.deepEqual(autoCalls, []); // 未批准前不动手
    assert.equal(r.proposals.length, 1);
    assert.equal(r.proposals[0].kind, 'state');
    // 批准 → 执行状态动作
    const d = await worker.decide({ id: r.proposals[0].id, decision: 'approve' });
    assert.equal(d.ok, true);
    assert.equal(d.status, 'applied');
    assert.deepEqual(autoCalls, [{ type: 'clear_cooldown', provider: 'ginka_free' }]);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('模型给出空 actions → needsHuman 明确标注（不静默空跑）', async () => {
  const env = tmpEnv();
  try {
    const { worker } = makeWorker(env, {
      llmReply: JSON.stringify({ diagnosis: '无可修动作', confidence: 0.4, actions: [], rationale: '需要人工。' }),
    });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    assert.equal(r.status, 'diagnosed');
    assert.equal(r.needsHuman, true);
    assert.deepEqual(r.autoActions, []);
    assert.deepEqual(r.proposals, []);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('clear_account_cooldowns：账号池 provider 可执行（不再被全冷却死锁卡住）', async () => {
  const env = tmpEnv();
  try {
    const reply = JSON.stringify({
      diagnosis: 'minimax 账号全部冷却',
      confidence: 0.8,
      actions: [{ type: 'clear_account_cooldowns', provider: 'minimax' }],
      rationale: '清账号级冷却后重新分配',
    });
    const { worker, autoCalls } = makeWorker(env, { llmReply: reply });
    const report = {
      day: DAY,
      checks: [
        { id: 'probe.minimax', status: 'fail', severity: 'major', code: 'account_all_cooled', provider: 'minimax', detail: '账号全部冷却中' },
      ],
    };
    const r = await worker.runAfterSelfcheck(report, {});
    assert.equal(r.status, 'diagnosed');
    assert.deepEqual(autoCalls, [{ type: 'clear_account_cooldowns', provider: 'minimax' }]);
    assert.equal(r.autoActions[0].ok, true);
    assert.equal(r.needsHuman, false);
    // 非账号池 provider 会被拒
    const bad = validatePlan([{ type: 'clear_account_cooldowns', provider: 'workbuddy' }], env.cfg);
    assert.equal(bad.rejected.length, 1);
    assert.match(bad.rejected[0].reason, /不是账号池/);
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

test('set_default_route：生成配置提议 → 批准 → defaultRoute 切换并备份', async () => {
  const env = tmpEnv();
  try {
    const cfg = JSON.parse(fs.readFileSync(env.configPath, 'utf8'));
    cfg.routes['pool-fast'] = { chain: [{ provider: 'workbuddy', model: 'm2' }] };
    fs.writeFileSync(env.configPath, JSON.stringify(cfg, null, 2), 'utf8');

    const reply = JSON.stringify({
      diagnosis: '默认路由走不通，切到备用路由',
      confidence: 0.7,
      actions: [{ type: 'set_default_route', route: 'pool-fast' }],
      rationale: 'pool-fast 只用 workbuddy',
    });
    const { worker } = makeWorker(env, { llmReply: reply });
    const r = await worker.runAfterSelfcheck(reportWithMajor(), {});
    assert.equal(r.status, 'diagnosed');
    assert.equal(r.proposals.length, 1);
    assert.equal(r.proposals[0].kind, 'config');
    assert.equal(r.proposals[0].action.type, 'set_default_route');
    // 未批准前不改配置
    assert.equal(JSON.parse(fs.readFileSync(env.configPath, 'utf8')).defaultRoute, 'pool-main');

    const d = await worker.decide({ id: r.proposals[0].id, decision: 'approve' });
    assert.equal(d.ok, true);
    assert.equal(d.status, 'applied');
    assert.equal(JSON.parse(fs.readFileSync(env.configPath, 'utf8')).defaultRoute, 'pool-fast');
    assert.ok(d.proposal.backupFile && fs.existsSync(d.proposal.backupFile));
  } finally { fs.rmSync(env.dir, { recursive: true, force: true }); }
});

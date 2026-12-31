import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageStore, usageDay } from '../lib/usage.mjs';
import { createPoolApp } from '../lib/app.mjs';
import {
  computeCreditDelta, collectBalanceObservations, collectDoubaoBalances,
  collectLoomyBalances, collectMinimaxBalances,
  createCreditBalanceTracker, applyCreditEstimates, rangeMsFromSummaryRange,
} from '../lib/credit-balances.mjs';

// ---------------- 纯函数：余额差值口径 ----------------

test('credit-balances: 余额下降算消耗、上升算补充、daily 跨天重置不误算', () => {
  const day1 = Date.parse('2026-12-31T10:00:00+08:00');
  const day2 = Date.parse('2027-01-01T00:30:00+08:00');
  // 同一天：permanent 与 daily 都下降 → 消耗相加
  let d = computeCreditDelta({ permanent: 500, daily: 2000 }, { permanent: 480, daily: 1500 }, day1, day1 + 60000);
  assert.deepEqual(d, { consumed: 520, added: 0, reset: false });
  // 同一天：余额上升（签到/补充）不算消耗
  d = computeCreditDelta({ permanent: 480, daily: 1500 }, { permanent: 5000, daily: 3000 }, day1, day1 + 120000);
  assert.deepEqual(d, { consumed: 0, added: 6020, reset: false });
  // 跨天：daily 从 5000 清零到 0 是每日重置，不算消耗
  d = computeCreditDelta({ permanent: 500, daily: 5000 }, { permanent: 500, daily: 0 }, day1, day2);
  assert.deepEqual(d, { consumed: 0, added: 0, reset: true });
  // 跨天：permanent 的下降仍是真消耗
  d = computeCreditDelta({ permanent: 500, daily: 5000 }, { permanent: 380, daily: 0 }, day1, day2);
  assert.deepEqual(d, { consumed: 120, added: 0, reset: true });
  // 跨天 daily 重置后签到补充 +5000 不算消耗
  d = computeCreditDelta({ permanent: 500, daily: 0 }, { permanent: 500, daily: 5000 }, day2, day2 + 60000);
  assert.deepEqual(d, { consumed: 0, added: 5000, reset: false });
  // 通用 total（豆包/MiniMax）
  assert.deepEqual(computeCreditDelta({ total: 100 }, { total: 91.5 }, day1, day1 + 1), { consumed: 8.5, added: 0, reset: false });
  assert.deepEqual(computeCreditDelta({ total: 100 }, { total: 120 }, day1, day1 + 1), { consumed: 0, added: 20, reset: false });
});

// ---------------- 只读余额采集（假 fetch） ----------------

test('credit-balances: 采集豆包 / Loomy / MiniMax 余额，失败静默', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-bal-collect-'));
  try {
    fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'state', 'loomy-accounts.json'), JSON.stringify([
      { userId: 'u1', session: 'sess-1', phone: '13800000000' },
      { userId: 'u2', session: 'sess-2' },
    ]));
    fs.writeFileSync(path.join(dir, 'state', 'minimax-accounts.json'), JSON.stringify([
      { uid: 'mm-a', accessToken: 'tok-a' },
      { uid: 'mm-b', accessToken: 'tok-b' },
    ]));
    const seen = [];
    const fetchImpl = async (url, init = {}) => {
      const u = String(url);
      seen.push({ url: u, headers: init.headers || {}, method: init.method || 'GET' });
      if (u === 'http://doubao.local/admin/balances') {
        return { ok: true, json: async () => ({ slots: [
          { slot: 1, loggedIn: true, remaining: 290, unit: '积分' },
          { slot: 2, loggedIn: false, remaining: 10 },
          { slot: 3, loggedIn: true, remaining: 15220 },
        ] }) };
      }
      if (u === 'http://loomy.local/api/workspace/auth/points-summary') {
        const token = init.headers?.token;
        if (token === 'sess-1') return { ok: true, json: async () => ({ data: { permanent: 500, daily: 2000 } }) };
        return { ok: 500, json: async () => ({}) };
      }
      if (u === 'http://minimax.local/matrix/api/v1/commerce/get_membership_info') {
        const auth = init.headers?.authorization || '';
        if (auth === 'Bearer tok-a') return { ok: true, json: async () => ({ op_credit_summary: { total_remaining_amount: 77 } }) };
        return { ok: true, json: async () => ({ total_remains_credit: '12,345' }) };
      }
      return { ok: false, json: async () => ({}) };
    };
    const cfg = { providers: {
      doubao: { baseUrl: 'http://doubao.local', apiKey: 'db-key' },
      loomy: { accountsKind: 'loomy', accountsFile: 'state/loomy-accounts.json', balanceBase: 'http://loomy.local' },
      minimax: { accountsKind: 'minimax', accountsFile: 'state/minimax-accounts.json', balanceBase: 'http://minimax.local' },
    } };
    const obs = await collectBalanceObservations(cfg, { dataDir: dir, fetchImpl });
    const doubao = obs.filter((x) => x.provider === 'doubao');
    assert.deepEqual(doubao.map((x) => [x.account, x.balances.total]).sort(), [['slot-1', 290], ['slot-3', 15220]]);
    assert.equal(doubao[0].unit, '积分');
    const loomy = obs.filter((x) => x.provider === 'loomy');
    assert.equal(loomy.length, 1);
    assert.deepEqual(loomy[0].balances, { permanent: 500, daily: 2000 });
    assert.equal(loomy[0].account, 'u1');
    const mm = obs.filter((x) => x.provider === 'minimax');
    assert.equal(mm.length, 2);
    assert.deepEqual(Object.fromEntries(mm.map((x) => [x.account, x.balances.total])), { 'mm-a': 77, 'mm-b': 12345 });
    assert.equal(seen.find((x) => x.url.includes('/admin/balances')).headers['x-api-key'], 'db-key');
    assert.equal(seen.find((x) => x.url.includes('points-summary')).headers.token, 'sess-1');
    assert.equal(seen.find((x) => x.url.includes('get_membership_info')).headers.authorization, 'Bearer tok-a');

    // 单家抛错不影响其它家；接口全失败返回空数组
    const badFetch = async (url) => {
      if (String(url).includes('/admin/balances')) return { ok: true, json: async () => ({ slots: [{ slot: 1, loggedIn: true, remaining: 5 }] }) };
      throw new Error('network down');
    };
    const partial = await collectBalanceObservations(cfg, { dataDir: dir, fetchImpl: badFetch });
    assert.equal(partial.length, 1);
    assert.equal(partial[0].provider, 'doubao');
    const empty = await collectBalanceObservations({ providers: { loomy: cfg.providers.loomy, minimax: cfg.providers.minimax } }, { dataDir: dir, fetchImpl: badFetch });
    assert.deepEqual(empty, []);
    // 直接调用单家采集也可用
    assert.equal((await collectDoubaoBalances(cfg.providers.doubao, { fetchImpl: badFetch })).length, 1);
    assert.deepEqual(await collectLoomyBalances(cfg.providers.loomy, { dataDir: dir, fetchImpl: badFetch }), []);
    assert.deepEqual(await collectMinimaxBalances(cfg.providers.minimax, { dataDir: dir, fetchImpl: badFetch }), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------- 快照差分 / 持久化 / 重启续差 / 单位分开 ----------------

test('credit-balances: tracker 记录 baseline/下降/上升，跨天重置不误算，重启继续差分，单位不混', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-bal-tracker-'));
  try {
    let t = Date.parse('2026-12-31T10:00:00+08:00');
    const tracker = createCreditBalanceTracker({ dataDir: dir, getCfg: () => ({}), now: () => t, retentionDays: 90 });
    const obs = (provider, account, balances, unit = '积分') => ({ provider, account, unit, balances });

    // baseline 写一行但不计消耗；同值不写新行
    let ev = tracker.recordObservations([obs('doubao', 'slot-1', { total: 100 })]);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, 'baseline');
    assert.equal(ev[0].consumed, 0);
    assert.equal(ev[0].estimated, true);
    assert.equal(ev[0].source, 'balance_delta');
    assert.deepEqual(tracker.recordObservations([obs('doubao', 'slot-1', { total: 100 })]), []);
    const ledgerFile = path.join(dir, 'usage', 'credit-balance-2026-12-31.jsonl');
    assert.equal(fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').length, 1);

    // 下降 → 消耗；上升 → 补充不算消耗
    t += 60000;
    ev = tracker.recordObservations([obs('doubao', 'slot-1', { total: 90 })]);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, 'decrease');
    assert.equal(ev[0].consumed, 10);
    t += 60000;
    ev = tracker.recordObservations([obs('doubao', 'slot-1', { total: 95 })]);
    assert.equal(ev[0].kind, 'increase');
    assert.equal(ev[0].consumed, 0);
    assert.equal(ev[0].added, 5);

    // Loomy 两账号：同日 daily 下降算消耗；跨天 daily 清零不算消耗，permanent 下降照算
    t += 60000;
    tracker.recordObservations([obs('loomy', 'u1', { permanent: 1000, daily: 5000 })]);
    t += 60000;
    ev = tracker.recordObservations([obs('loomy', 'u1', { permanent: 1000, daily: 4000 })]);
    assert.equal(ev[0].consumed, 1000);
    assert.equal(ev[0].kind, 'decrease');

    // 跨天：daily 5000 重置为 0（不消费），permanent 1000 -> 900（消费 100）
    t = Date.parse('2027-01-01T00:05:00+08:00');
    ev = tracker.recordObservations([obs('loomy', 'u1', { permanent: 900, daily: 0 })]);
    assert.equal(ev[0].consumed, 100);
    assert.equal(ev[0].added, 0);
    assert.equal(ev[0].kind, 'decrease');

    // 跨天仅 daily 重置（permanent 不变）→ 不写消耗；再同日 daily 下降算消耗
    t = Date.parse('2027-01-02T00:05:00+08:00');
    ev = tracker.recordObservations([obs('loomy', 'u2', { permanent: 10, daily: 5000 })]);
    assert.equal(ev[0].kind, 'baseline');
    t = Date.parse('2027-01-03T00:05:00+08:00');
    ev = tracker.recordObservations([obs('loomy', 'u2', { permanent: 10, daily: 0 })]);
    assert.equal(ev[0].kind, 'reset');
    assert.equal(ev[0].consumed, 0);
    assert.equal(ev[0].added, 0);
    t = Date.parse('2027-01-03T00:10:00+08:00');
    ev = tracker.recordObservations([obs('loomy', 'u2', { permanent: 10, daily: 5000 })]);
    assert.equal(ev[0].kind, 'increase');
    assert.equal(ev[0].consumed, 0);
    t = Date.parse('2027-01-03T00:15:00+08:00');
    ev = tracker.recordObservations([obs('loomy', 'u2', { permanent: 10, daily: 4800 })]);
    assert.equal(ev[0].consumed, 200);

    // 另一家不同单位（自定义 provider）单独分组，不跨上游相加
    t = Date.parse('2027-01-03T00:20:00+08:00');
    tracker.recordObservations([obs('custom', 'c1', { total: 50 }, '点')]);
    t += 1000;
    tracker.recordObservations([obs('custom', 'c1', { total: 40 }, '点')]);

    const all = tracker.summary();
    const by = Object.fromEntries(all.map((x) => [x.provider, x]));
    assert.equal(by.doubao.credits, 10);
    assert.equal(by.doubao.added, 5);
    assert.equal(by.doubao.samples, 1);
    assert.equal(by.doubao.unit, '积分');
    assert.equal(by.doubao.estimated, true);
    assert.equal(by.doubao.source, 'balance_delta');
    assert.equal(by.loomy.credits, 1300); // 1000 + 100 + 200
    assert.equal(by.custom.credits, 10);
    assert.equal(by.custom.unit, '点');
    assert.equal(all.reduce((a, x) => a + x.credits, 0), 1320, '各上游独立列出，不做跨上游合并字段');

    // 时间范围过滤（北京时间按天）
    const dayLast = tracker.summary({ sinceMs: Date.parse('2027-01-03T00:00:00+08:00'), untilMs: Date.parse('2027-01-04T00:00:00+08:00') });
    const byDay = Object.fromEntries(dayLast.map((x) => [x.provider, x]));
    assert.equal(byDay.loomy.credits, 200);
    assert.equal(byDay.doubao, undefined);
    assert.equal(byDay.custom.credits, 10);

    // 重启：新 tracker 从 state 继续差分（同一余额下降 5 不会当成 baseline 漏记）
    t += 60000;
    const tracker2 = createCreditBalanceTracker({ dataDir: dir, getCfg: () => ({}), now: () => t });
    ev = tracker2.recordObservations([obs('doubao', 'slot-1', { total: 90 })]);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].kind, 'decrease');
    assert.equal(ev[0].consumed, 5);
    const again = Object.fromEntries(tracker2.summary().map((x) => [x.provider, x]));
    assert.equal(again.doubao.credits, 15);
    assert.equal(again.doubao.samples, 2);

    // 刷新走 getCfg + 注入 fetch，不抛错
    let called = 0;
    const t3 = createCreditBalanceTracker({
      dataDir: dir, now: () => t,
      getCfg: () => ({ providers: { doubao: { baseUrl: 'http://db.local', apiKey: 'k' } } }),
      fetchImpl: async () => { called += 1; return { ok: true, json: async () => ({ slots: [{ slot: 1, loggedIn: true, remaining: 90 }] }) }; },
    });
    const rr = await t3.refresh();
    assert.equal(rr.ok, true);
    assert.equal(called, 1);
    assert.equal(rr.observations, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('credit-balances: 时间范围过滤、账本保留期清理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-bal-prune-'));
  try {
    const day1 = Date.parse('2026-12-29T10:00:00+08:00');
    const day3 = Date.parse('2026-12-31T10:00:00+08:00');
    const t1 = createCreditBalanceTracker({ dataDir: dir, getCfg: () => ({}), now: () => day1, retentionDays: 2 });
    t1.recordObservations([{ provider: 'doubao', account: 's', unit: '积分', balances: { total: 100 } }]);
    const t3 = createCreditBalanceTracker({ dataDir: dir, getCfg: () => ({}), now: () => day3, retentionDays: 2 });
    t3.recordObservations([{ provider: 'doubao', account: 's', unit: '积分', balances: { total: 90 } }]);
    // 12-29 早于 12-31 保留 2 天（12-30 起）→ 被清理
    const files = fs.readdirSync(path.join(dir, 'usage'));
    assert.deepEqual(files, ['credit-balance-2026-12-31.jsonl']);
    assert.equal(t3.summary().find((x) => x.provider === 'doubao').credits, 10, '旧的 baseline 文件已清理，12-31 的下降事件仍计消耗');
    assert.equal(usageDay(day3), '2026-12-31');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------- 合并进 usage summary：WorkBuddy 精确值不被覆盖，totals 不混算 ----------------

test('credit-balances: applyCreditEstimates 保留上游精确积分、估算独立标注、不写入 totals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-bal-merge-'));
  try {
    const nowMs = Date.parse('2026-12-31T12:00:00+08:00');
    const store = createUsageStore({ dataDir: dir, now: () => nowMs, retentionDays: 90 });
    store.record({ at: nowMs - 1000, route: 'main', provider: 'workbuddy', model: 'm', account: 'a', ok: true, status: 200, outcome: 'ok', inputTokens: 10, outputTokens: 5, totalTokens: 15, credit: 1.5, creditUnit: 'credits', creditSource: 'upstream' });
    store.record({ at: nowMs - 1000, route: 'main', provider: 'loomy', model: 'm', account: 'u1', ok: true, status: 200, outcome: 'ok', inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    store.record({ at: nowMs - 1000, route: 'main', provider: 'oai', model: 'm', account: 'x', ok: true, status: 200, outcome: 'ok', inputTokens: 2, outputTokens: 1, totalTokens: 3 });
    const base = store.summary({ days: 1 });
    const estimates = [
      { provider: 'workbuddy', unit: 'credits', estimated: true, source: 'balance_delta', credits: 99, added: 0, samples: 5, observations: 9, accounts: 2, lastAt: nowMs },
      { provider: 'doubao', unit: '积分', estimated: true, source: 'balance_delta', credits: 42, added: 0, samples: 3, observations: 6, accounts: 2, lastAt: nowMs },
      { provider: 'loomy', unit: '积分', estimated: true, source: 'balance_delta', credits: 0, added: 0, samples: 0, observations: 2, accounts: 1, lastAt: nowMs },
    ];
    const merged = applyCreditEstimates(base, estimates);
    const cp = Object.fromEntries(merged.creditsByProvider.map((x) => [x.provider, x]));

    // WorkBuddy：上游逐请求精确值保持，不被估算覆盖
    assert.equal(cp.workbuddy.credits, 1.5);
    assert.equal(cp.workbuddy.creditRequests, 1);
    assert.equal(cp.workbuddy.source, 'upstream');
    assert.equal(cp.workbuddy.estimated, false);
    assert.equal(cp.workbuddy.estimate.credits, 99);

    // 无上游逐请求、有余额估算：单独标注 estimated/source，credits 用估算值
    assert.equal(cp.doubao.estimated, true);
    assert.equal(cp.doubao.source, 'balance_delta');
    assert.equal(cp.doubao.credits, 42);
    assert.equal(cp.doubao.creditRequests, 0);
    assert.equal(cp.doubao.unit, '积分');
    assert.equal(cp.doubao.requests, 0);
    assert.equal(cp.doubao.estimatedSamples, 3);
    assert.equal(cp.doubao.estimatedObservations, 6);
    assert.equal(cp.doubao.estimatedAccounts, 2);

    assert.equal(cp.loomy.estimated, true);
    assert.equal(cp.loomy.credits, 0);
    assert.equal(cp.loomy.requests, 1);
    assert.equal(cp.loomy.estimatedObservations, 2);

    // 没有估算也没有上游积分的 provider 保持原样，不伪造「估算」
    assert.equal(cp.oai.estimated, undefined);
    assert.equal(cp.oai.source, undefined);
    assert.equal(cp.oai.credits, 0);

    // totals / byDay 仍无积分合计（不跨上游混算）
    assert.equal(merged.totals.credits, undefined);
    assert.equal(merged.byDay.find((d) => d.day === '2026-12-31').credits, undefined);
    assert.equal(merged.totals.requests, 3);

    // byProvider 保持一致口径
    const bp = Object.fromEntries(merged.byProvider.map((x) => [x.name, x]));
    assert.equal(bp.workbuddy.credits, 1.5);
    assert.equal(bp.workbuddy.creditSource, 'upstream');
    assert.equal(bp.workbuddy.estimated, false);
    assert.equal(bp.doubao, undefined, '仅估算无请求的 provider 不塞进请求维度表');
    assert.equal(bp.loomy.credits, 0);
    assert.equal(bp.loomy.creditSource, 'balance_delta');
    assert.equal(bp.loomy.estimated, true);
    assert.equal(bp.oai.estimated, undefined);

    // 空估算时保持原对象条目不变
    const same = applyCreditEstimates(base, []);
    assert.deepEqual(same.creditsByProvider, base.creditsByProvider);
    assert.deepEqual(same.byProvider, base.byProvider);

    // range 工具
    assert.deepEqual(rangeMsFromSummaryRange(merged.range), {
      sinceMs: Date.parse(merged.range.since), untilMs: Date.parse(merged.range.until),
    });
    assert.deepEqual(rangeMsFromSummaryRange({ since: null, until: null }), { sinceMs: null, untilMs: null });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------- 集成：/admin/usage 输出估算字段（无请求记录的 provider 也出现） ----------------

test('credit-balances: pool /admin/usage 合并余额估算，不混入 totals', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-bal-e2e-'));
  let app;
  try {
    const cfg = {
      listen: '127.0.0.1:0', poolApiKey: 'k', defaultRoute: 'r',
      providers: { p: { type: 'anthropic', baseUrl: 'http://127.0.0.1:1', apiKey: 'x', model: 'm' } },
      routes: { r: { chain: [{ provider: 'p', model: 'm' }] } },
    };
    const cfgPath = path.join(dir, 'config.json');
    fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
    app = createPoolApp({ configPath: cfgPath, dataDir: dir });
    await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    const now = Date.now();
    app.creditBalances.recordObservations([
      { provider: 'doubao', account: 'slot-1', unit: '积分', balances: { total: 100 } },
    ], { at: now - 1000 });
    app.creditBalances.recordObservations([
      { provider: 'doubao', account: 'slot-1', unit: '积分', balances: { total: 70 } },
    ], { at: now });
    const r = await fetch(base + '/admin/usage?days=1', { headers: { 'x-api-key': 'k' } });
    assert.equal(r.status, 200);
    const j = await r.json();
    const cp = Object.fromEntries(j.creditsByProvider.map((x) => [x.provider, x]));
    assert.equal(cp.doubao.credits, 30);
    assert.equal(cp.doubao.estimated, true);
    assert.equal(cp.doubao.source, 'balance_delta');
    assert.equal(cp.doubao.unit, '积分');
    assert.equal(cp.doubao.creditRequests, 0);
    assert.equal(cp.doubao.estimatedSamples, 1);
    assert.equal(cp.doubao.estimatedObservations, 2);
    assert.equal(cp.doubao.estimatedAccounts, 1);
    assert.equal(j.totals.credits, undefined);
    assert.equal(j.totals.requests, 0);
    // 最近请求端点不受影响
    const recent = await (await fetch(base + '/admin/usage/recent?days=1', { headers: { 'x-api-key': 'k' } })).json();
    assert.equal(recent.total, 0);
  } finally {
    try { await new Promise((resolve) => app?.server.close(resolve)); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

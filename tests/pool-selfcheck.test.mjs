import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  parseAt, beijingNow, isDue, listSelfcheckFiles, readLatestSelfcheck,
  pruneSelfcheckFiles, createSelfcheck, BEIJING_OFFSET_MS, DEFAULT_KEEP_DAYS,
} from '../lib/selfcheck.mjs';

const tcpOk = async () => ({ ok: true });

function tmpStateDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-selfcheck-'));
}

/** 北京时间 → 时间戳（测试用） */
function bjTs(y, mo, d, h = 0, mi = 0) {
  return Date.UTC(y, mo - 1, d, h, mi) - BEIJING_OFFSET_MS;
}

// ---------------------------------------------------------------------------
// 纯函数：时间解析 / 北京日期 / 该不该跑
// ---------------------------------------------------------------------------
test('parseAt: 合法 HH:MM 解析，非法或越界回落 08:30', () => {
  assert.deepEqual(parseAt('08:30'), { hour: 8, minute: 30 });
  assert.deepEqual(parseAt(' 7:05 '), { hour: 7, minute: 5 });
  assert.deepEqual(parseAt('23:59'), { hour: 23, minute: 59 });
  for (const bad of ['', null, undefined, 'abc', '24:00', '12:60', '-1:00']) {
    assert.deepEqual(parseAt(bad), { hour: 8, minute: 30 });
  }
});

test('beijingNow: 用 UTC+8 算日期与时间（UTC 前一天也算对）', () => {
  // UTC 2026-12-29 16:30 = 北京 2026-12-30 00:30
  const ts = Date.UTC(2026, 11, 29, 16, 30);
  const n = beijingNow(ts);
  assert.equal(n.day, '2026-12-30');
  assert.equal(n.hhmm, '00:30');
  assert.equal(n.minutes, 30);
  assert.equal(beijingNow(bjTs(2026, 12, 30, 8, 30)).hhmm, '08:30');
});

test('isDue: 未到点不跑；到点且当天没跑过才跑；当天已跑过不再跑', () => {
  const before = bjTs(2026, 12, 30, 8, 29);
  const at = bjTs(2026, 12, 30, 8, 30);
  const later = bjTs(2026, 12, 30, 11, 0);
  assert.equal(isDue({ ts: before }), false);
  assert.equal(isDue({ ts: at }), true);
  assert.equal(isDue({ ts: later }), true); // 错过 08:30 也能补跑
  assert.equal(isDue({ ts: later, lastDay: '2026-12-30' }), false); // 当天已跑过
  assert.equal(isDue({ ts: later, lastDay: '2026-12-29' }), true); // 昨天的结果不算
  assert.equal(isDue({ ts: later, at: '12:00' }), false); // 自定义时刻
  assert.equal(isDue({ ts: later, at: 'bad' }), true); // 非法时刻回落 08:30
});

// ---------------------------------------------------------------------------
// 结果文件：列举 / 读最新 / 修剪
// ---------------------------------------------------------------------------
test('listSelfcheckFiles / readLatestSelfcheck: 只认 selfcheck-YYYY-MM-DD.json，按日期取最新', () => {
  const dir = tmpStateDir();
  try {
    assert.deepEqual(listSelfcheckFiles(dir), []);
    assert.equal(readLatestSelfcheck(dir), null);
    fs.writeFileSync(path.join(dir, 'selfcheck-2026-12-28.json'), '{"day":"2026-12-28"}');
    fs.writeFileSync(path.join(dir, 'selfcheck-2026-12-30.json'), '{"day":"2026-12-30"}');
    fs.writeFileSync(path.join(dir, 'selfcheck-2026-12-29.json'), '{"day":"2026-12-29"}');
    fs.writeFileSync(path.join(dir, 'selfcheck-bad.json'), '{}');
    fs.writeFileSync(path.join(dir, 'checkin-2026-12-31.json'), '{}');
    assert.deepEqual(listSelfcheckFiles(dir), [
      'selfcheck-2026-12-28.json', 'selfcheck-2026-12-29.json', 'selfcheck-2026-12-30.json',
    ]);
    assert.equal(readLatestSelfcheck(dir).day, '2026-12-30');
    // 最新文件坏了 → null，不抛
    fs.writeFileSync(path.join(dir, 'selfcheck-2026-12-30.json'), '{oops');
    assert.equal(readLatestSelfcheck(dir), null);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('pruneSelfcheckFiles: 只保留最近 keepDays 份，其它类型文件不动', () => {
  const dir = tmpStateDir();
  try {
    const days = ['26', '27', '28', '29', '30'];
    for (const d of days) fs.writeFileSync(path.join(dir, `selfcheck-2026-12-${d}.json`), '{}');
    fs.writeFileSync(path.join(dir, 'checkin-2026-12-26.json'), '{}');
    const removed = pruneSelfcheckFiles(dir, 3);
    assert.deepEqual(removed, ['selfcheck-2026-12-26.json', 'selfcheck-2026-12-27.json']);
    assert.deepEqual(listSelfcheckFiles(dir), [
      'selfcheck-2026-12-28.json', 'selfcheck-2026-12-29.json', 'selfcheck-2026-12-30.json',
    ]);
    assert.ok(fs.existsSync(path.join(dir, 'checkin-2026-12-26.json')));
    assert.equal(DEFAULT_KEEP_DAYS >= 7, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// createSelfcheck：完整跑一次
// ---------------------------------------------------------------------------
function baseCfg() {
  return {
    defaultRoute: 'pool-main',
    providers: {
      ginka_free: { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey: 'sk-1' },
      workbuddy: { type: 'anthropic', baseUrl: 'http://127.0.0.1:3088/codebuddy/anthropic', apiKey: 'sk-2' },
      doubao: { type: 'anthropic', baseUrl: 'http://127.0.0.1:8791', apiKey: 'sk-3' },
      loomy: { type: 'openai', baseUrl: 'https://loomyad.xunfei.cn/api/v1', apiKey: 'sk-4', accountsKind: 'loomy' },
    },
    routes: {
      'pool-main': {
        chain: [
          { provider: 'ginka_free', model: 'm1', window: ['08:30', '23:00'] },
          { provider: 'loomy', model: 'm2' },
          { provider: 'workbuddy', model: 'm3' },
          { provider: 'doubao', model: 'm4' },
        ],
      },
    },
  };
}

function fakeUiData(overrides = {}) {
  return {
    workbuddy: { accounts: [{ userId: 'u1', available: 100 }, { userId: 'u2', available: 20 }] },
    doubao: { slots: [{ slot: 1, loggedIn: true, remaining: 500 }, { slot: 2, loggedIn: false, remaining: 0 }] },
    loomy: { accounts: [{ daily: 1000, permanent: 50 }] },
    minimax: { accounts: [{ credit: 30, expiresAt: null }] },
    checkin: { at: '2026-12-30T11:37:35', queue: [{ label: 'WorkBuddy u1', ok: true }, { label: 'Loomy x', ok: true }] },
    ...overrides,
  };
}

function okFetch(calls = []) {
  return async (url) => {
    calls.push(String(url));
    if (String(url).includes('/health')) return { status: 200, ok: true };
    return { status: 404, ok: false };
  };
}

function routesWith(skipByProvider = {}) {
  return () => ({
    'pool-main': [
      { provider: 'ginka_free', model: 'm1', skip: skipByProvider.ginka_free || null },
      { provider: 'loomy', model: 'm2', skip: skipByProvider.loomy || null },
      { provider: 'workbuddy', model: 'm3', skip: skipByProvider.workbuddy || null },
      { provider: 'doubao', model: 'm4', skip: skipByProvider.doubao || null },
    ],
  });
}

test('run(): 全健康时报告 ok，落盘且包含配置/路由/下游/账号/探活五类检查', async () => {
  const dir = tmpStateDir();
  try {
    const calls = [];
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async (name) => ({ ok: true, status: 200, ms: 12, name }),
      fetchImpl: okFetch(calls),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 8, 30),
    });
    const report = await sc.run({ reason: 'schedule' });
    assert.equal(report.day, '2026-12-30');
    assert.equal(report.ok, true);
    assert.equal(report.summary.fail, 0);
    const ids = report.checks.map((c) => c.id);
    assert.ok(ids.includes('config.providers'));
    assert.ok(ids.includes('config.credentials'));
    assert.ok(ids.includes('route.pool-main'));
    assert.ok(ids.includes('downstreamhttp://127.0.0.1:3088'));
    assert.ok(ids.includes('downstreamhttp://127.0.0.1:8791'));
    assert.ok(ids.includes('accounts.workbuddy'));
    assert.ok(ids.includes('accounts.doubao'));
    assert.ok(ids.includes('accounts.checkin'));
    assert.ok(ids.includes('probe.ginka_free'));
    assert.ok(ids.includes('probe.loomy'));
    // 下游只探活本机 127.0.0.1 的 baseUrl，且每个 origin 只探一次
    assert.deepEqual(calls.sort(), ['http://127.0.0.1:3088/health', 'http://127.0.0.1:8791/health']);
    // 落盘
    assert.deepEqual(listSelfcheckFiles(dir), ['selfcheck-2026-12-30.json']);
    assert.equal(readLatestSelfcheck(dir).day, '2026-12-30');
    assert.equal(readLatestSelfcheck(dir).reason, 'schedule');
    // 账号摘要数字正确（workbuddy 余额合计 120，豆包只算已登录 1 个槽 500）
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.match(byId['accounts.workbuddy'].detail, /2 个号.*120/);
    assert.match(byId['accounts.doubao'].detail, /1 个已登录.*500/);
    assert.equal(byId['accounts.checkin'].status, 'ok');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run(): 配置缺 provider / 无凭据、下游挂、探活失败、签到跨天 → 对应检查 fail 或 warn', async () => {
  const dir = tmpStateDir();
  try {
    const cfg = baseCfg();
    cfg.routes['pool-main'].chain.push({ provider: 'ghost', model: 'x' });
    delete cfg.providers.doubao.apiKey; // doubao 无凭据
    const sc = createSelfcheck({
      getCfg: () => cfg,
      describeRoutes: routesWith({ loomy: 'cooldown' }),
      stateDir: dir,
      collectUiData: async () => fakeUiData({ checkin: { at: '2026-12-29T08:30:00', queue: [] } }),
      probeProvider: async (name) => (name === 'workbuddy' ? { ok: false, status: 502, detail: 'HTTP 502 upstream down' } : { ok: true, status: 200, ms: 5 }),
      fetchImpl: async (url) => (String(url).includes('8791') ? { status: 0, ok: false, error: 'ECONNREFUSED' } : { status: 200, ok: true }),
      tcpProbe: async (host, port) => (port === 8791 ? { ok: false, error: 'ECONNREFUSED' } : { ok: true }),
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const report = await sc.run({});
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(report.ok, false);
    assert.equal(byId['config.providers'].status, 'fail');
    assert.match(byId['config.providers'].detail, /ghost/);
    assert.equal(byId['config.credentials'].status, 'fail');
    assert.match(byId['config.credentials'].detail, /doubao/);
    assert.equal(byId['route.pool-main'].status, 'warn');
    assert.match(byId['route.pool-main'].detail, /loomy\(cooldown\)/);
    assert.equal(byId['downstreamhttp://127.0.0.1:8791'].status, 'fail');
    assert.equal(byId['downstreamhttp://127.0.0.1:3088'].status, 'ok');
    assert.equal(byId['probe.workbuddy'].status, 'warn');
    assert.match(byId['probe.workbuddy'].detail, /502/);
    assert.equal(byId['accounts.checkin'].status, 'warn');
    assert.match(byId['accounts.checkin'].detail, /2026-12-29/);
    assert.ok(report.summary.fail >= 3);
    assert.ok(report.summary.warn >= 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('placeholder 占位兜底槽：没填 key 不算凭据失败、路由不 warn、探活记 skip 且不调 probeProvider', async () => {
  const dir = tmpStateDir();
  try {
    const cfg = baseCfg();
    cfg.providers.apikey_1 = { type: 'anthropic', baseUrl: '', apiKey: '', model: '', placeholder: true };
    cfg.routes['pool-main'].chain.push({ provider: 'apikey_1' });
    const called = [];
    const sc = createSelfcheck({
      getCfg: () => cfg,
      describeRoutes: () => ({
        ...routesWith()(),
        'pool-main': [...routesWith()()['pool-main'], { provider: 'apikey_1', model: null, skip: 'no_apiKey' }],
      }),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async (name) => { called.push(name); return { ok: true, status: 200, ms: 5 }; },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const report = await sc.run({});
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(report.ok, true);
    assert.equal(byId['config.credentials'].status, 'ok');
    assert.equal(byId['route.pool-main'].status, 'ok');
    assert.match(byId['route.pool-main'].detail, /apikey_1\(no_apiKey\)/);
    assert.equal(byId['probe.apikey_1'].status, 'skip');
    assert.match(byId['probe.apikey_1'].detail, /placeholder/);
    assert.ok(!called.includes('apikey_1'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run(): probe=false 跳过探活；探活返回 skipped 记 skip；未接 ui-data 时账号项 skip', async () => {
  const dir = tmpStateDir();
  try {
    // probe=false
    const sc1 = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async () => { throw new Error('不应该被调用'); },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r1 = await sc1.run({ probe: false });
    const p1 = r1.checks.find((c) => c.id === 'probe');
    assert.equal(p1.status, 'skip');

    // skipped 探活
    const sc2 = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async () => ({ ok: true, skipped: true, detail: '当日已耗尽，未探测' }),
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r2 = await sc2.run({});
    const p2 = r2.checks.filter((c) => c.id.startsWith('probe.'));
    assert.equal(p2.length, 4);
    assert.ok(p2.every((c) => c.status === 'skip' && /耗尽/.test(c.detail)));
    assert.equal(r2.ok, true); // skip 不算失败

    // 没有 collectUiData / probeProvider
    const sc3 = createSelfcheck({ getCfg: baseCfg, describeRoutes: routesWith(), stateDir: dir, fetchImpl: okFetch(),
      tcpProbe: tcpOk, now: () => bjTs(2026, 12, 30, 9, 0) });
    const r3 = await sc3.run({});
    assert.equal(r3.checks.find((c) => c.id === 'accounts').status, 'skip');
    assert.equal(r3.checks.find((c) => c.id === 'probe').status, 'skip');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('run(): getCfg 抛错、collectUiData 抛错都记 fail 而不崩溃；同日重跑覆盖当天文件', async () => {
  const dir = tmpStateDir();
  try {
    const scBad = createSelfcheck({
      getCfg: () => { throw new Error('config 损坏'); },
      describeRoutes: routesWith(),
      stateDir: dir,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r = await scBad.run({ probe: false });
    assert.equal(r.ok, false);
    assert.equal(r.checks[0].id, 'config');
    assert.equal(r.checks[0].status, 'fail');
    assert.match(r.checks[0].detail, /config 损坏/);

    // 同日第二次跑：覆盖同一文件，不产生新文件
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => { throw new Error('下游超时'); },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 10, 0),
    });
    const r1 = await sc.run({ probe: false, reason: 'manual' });
    const r2 = await sc.run({ probe: false, reason: 'manual' });
    assert.equal(r1.checks.find((c) => c.id === 'accounts').status, 'fail');
    assert.deepEqual(listSelfcheckFiles(dir), ['selfcheck-2026-12-30.json']);
    assert.equal(readLatestSelfcheck(dir).day, '2026-12-30');
    assert.equal(r2.beijingTime, '10:00');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('due(): 按 state 下的结果文件判断（当天文件存在即不再跑）', () => {
  const dir = tmpStateDir();
  try {
    let now = bjTs(2026, 12, 30, 8, 29);
    const sc = createSelfcheck({ getCfg: baseCfg, describeRoutes: routesWith(), stateDir: dir, fetchImpl: okFetch(),
      tcpProbe: tcpOk, now: () => now });
    assert.equal(sc.due(), false); // 未到点且没有文件
    now = bjTs(2026, 12, 30, 8, 31);
    assert.equal(sc.due(), true);
    assert.equal(sc.latest(), null);
    fs.writeFileSync(path.join(dir, 'selfcheck-2026-12-30.json'), JSON.stringify({ day: '2026-12-30', ok: true }));
    assert.equal(sc.due(), false);
    assert.equal(sc.latest().day, '2026-12-30');
    // 第二天再次 due
    now = bjTs(2026, 12, 31, 8, 31);
    assert.equal(sc.due(), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------------------------------------------------------------------
// 自修阶段（repair pass）
// ---------------------------------------------------------------------------
test('repair: 探活通过但路由还在冷却 → 清冷却并复检路由', async () => {
  const dir = tmpStateDir();
  try {
    const skip = { loomy: 'cooldown' };
    const calls = [];
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: () => ({
        'pool-main': baseCfg().routes['pool-main'].chain.map((e) => ({
          provider: e.provider, model: e.model,
          skip: skip[e.provider] || null,
          cooldownUntil: skip[e.provider] ? 123 : null,
        })),
      }),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async () => ({ ok: true, status: 200, ms: 5 }),
      repairers: {
        resetCooldown: async (p) => { calls.push(p); skip[p] = ''; return { ok: true, detail: '探活已通过，清除冷却' }; },
      },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r = await sc.run({});
    assert.deepEqual(calls, ['loomy']);
    assert.equal(r.repaired, true);
    assert.equal(r.repairs.length, 1);
    assert.equal(r.repairs[0].action, 'reset-cooldown');
    assert.equal(r.repairs[0].ok, true);
    assert.equal(r.repairs[0].id, 'cooldown.loomy');
    const route = r.checks.find((c) => c.id === 'route.pool-main');
    assert.equal(route.status, 'ok'); // 复检后不再有异常跳过
    assert.equal(readLatestSelfcheck(dir).repaired, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repair: 探活失败时不清冷却', async () => {
  const dir = tmpStateDir();
  try {
    const calls = [];
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith({ loomy: 'cooldown' }),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async (name) => (name === 'loomy' ? { ok: false, status: 429, detail: 'HTTP 429 busy' } : { ok: true, status: 200, ms: 5 }),
      repairers: { resetCooldown: async (p) => { calls.push(p); return { ok: true, detail: 'x' }; } },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r = await sc.run({});
    assert.deepEqual(calls, []);
    assert.equal(r.repairs.length, 0);
    assert.equal(r.repaired, false);
    assert.equal(r.checks.find((c) => c.id === 'route.pool-main').status, 'warn');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repair: 当日耗尽标记被验真后清除 → 重探并把探活项更新为正常', async () => {
  const dir = tmpStateDir();
  try {
    let marked = true;
    const probeCalls = [];
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: () => ({
        'pool-main': baseCfg().routes['pool-main'].chain.map((e) => ({
          provider: e.provider, model: e.model,
          skip: e.provider === 'ginka_free' && marked ? 'exhausted' : null,
        })),
      }),
      stateDir: dir,
      collectUiData: async () => fakeUiData(),
      probeProvider: async (name) => {
        probeCalls.push(name);
        if (name === 'ginka_free' && marked) return { ok: true, skipped: true, detail: '当日已耗尽，未探测' };
        return { ok: true, status: 200, ms: 7 };
      },
      repairers: {
        clearExhausted: async (p) => { marked = false; return { ok: true, detail: `探活通过，已清除 ${p} 的耗尽标记` }; },
      },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r = await sc.run({});
    const rep = r.repairs.find((x) => x.action === 'clear-exhausted');
    assert.equal(rep.ok, true);
    assert.equal(rep.id, 'exhausted.ginka_free');
    const p = r.checks.find((c) => c.id === 'probe.ginka_free');
    assert.equal(p.status, 'ok');
    assert.match(p.detail, /HTTP 200/);
    assert.equal(probeCalls.filter((n) => n === 'ginka_free').length, 2); // 检查一次 + 修复后复探一次
    assert.equal(r.checks.find((c) => c.id === 'route.pool-main').status, 'ok');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repair: 签到缺失时重跑并复检；下游挂了触发重启；repair=false 时只检不修', async () => {
  const dir = tmpStateDir();
  try {
    let uiData = fakeUiData({ checkin: { at: '2026-12-29T08:30:00', queue: [] } });
    const called = [];
    let downstreamUp = false;
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => uiData,
      probeProvider: async () => ({ ok: true, status: 200, ms: 5 }),
      repairers: {
        runCheckin: async () => { called.push('checkin'); uiData = fakeUiData(); return { ok: true, detail: '已重跑 checkin.py' }; },
        restartDownstream: async (origin) => { called.push('restart:' + origin); downstreamUp = true; return { ok: true, detail: '已重新拉起' }; },
      },
      fetchImpl: async (url) => (String(url).includes('8791') && !downstreamUp
        ? { status: 0, ok: false, error: 'ECONNREFUSED' }
        : { status: 200, ok: true }),
      tcpProbe: async (host, port) => (port === 8791 && !downstreamUp ? { ok: false, error: 'ECONNREFUSED' } : { ok: true }),
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    // repair=false：只检不修
    const r0 = await sc.run({ repair: false });
    assert.deepEqual(called, []);
    assert.equal(r0.repairs.length, 0);
    assert.equal(r0.repaired, false);
    assert.equal(r0.checks.find((c) => c.id === 'accounts.checkin').status, 'warn');
    assert.equal(r0.checks.find((c) => c.id === 'downstreamhttp://127.0.0.1:8791').status, 'fail');

    const r = await sc.run({});
    assert.deepEqual(called.sort(), ['checkin', 'restart:http://127.0.0.1:8791'].sort());
    assert.equal(r.repaired, true);
    assert.equal(r.repairs.length, 2);
    assert.ok(r.repairs.every((x) => x.ok));
    assert.equal(r.checks.find((c) => c.id === 'accounts.checkin').status, 'ok');
    assert.equal(r.checks.find((c) => c.id === 'downstreamhttp://127.0.0.1:8791').status, 'ok');
    assert.equal(r.ok, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repair: MiniMax token 临期 WARN 触发刷新并复检账号项', async () => {
  const dir = tmpStateDir();
  try {
    const now = bjTs(2026, 12, 30, 9, 0);
    let expired = true;
    const called = [];
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => fakeUiData({
        minimax: { accounts: [{ credit: 30, expiresAt: new Date(now + (expired ? 20 * 60 * 1000 : 10 * 3600 * 1000)).toISOString() }] },
      }),
      probeProvider: async () => ({ ok: true, status: 200, ms: 5 }),
      repairers: {
        refreshTokens: async () => { called.push('refresh'); expired = false; return { ok: true, detail: '已刷新 1 个号: mm1' }; },
      },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => now,
    });
    const r = await sc.run({});
    assert.deepEqual(called, ['refresh']);
    assert.equal(r.repairs[0].action, 'refresh-tokens');
    assert.equal(r.checks.find((c) => c.id === 'accounts.minimax').status, 'ok');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('repair: 修复钩子抛错不崩，记为失败并继续跑完；不存在的修复器不触发', async () => {
  const dir = tmpStateDir();
  try {
    const sc = createSelfcheck({
      getCfg: baseCfg,
      describeRoutes: routesWith(),
      stateDir: dir,
      collectUiData: async () => fakeUiData({ checkin: { at: '', queue: [] } }),
      probeProvider: async () => ({ ok: true, status: 200, ms: 5 }),
      repairers: {
        runCheckin: async () => { throw new Error('python 不存在'); },
        resetCooldown: async () => ({ ok: false, detail: '不应被调用' }),
      },
      fetchImpl: okFetch(),
      tcpProbe: tcpOk,
      now: () => bjTs(2026, 12, 30, 9, 0),
    });
    const r = await sc.run({});
    assert.equal(r.repairs.length, 1);
    assert.equal(r.repairs[0].action, 'run-checkin');
    assert.equal(r.repairs[0].ok, false);
    assert.match(r.repairs[0].detail, /python 不存在/);
    assert.equal(r.repaired, false);
    assert.equal(r.checks.find((c) => c.id === 'accounts.checkin').status, 'warn');
    assert.equal(readLatestSelfcheck(dir).repairs.length, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

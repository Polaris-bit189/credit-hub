import { test } from 'node:test';
import assert from 'node:assert/strict';

import { decorateCheck, buildSummary, buildVerdict, defaultSeverity } from '../lib/selfcheck-report.mjs';

const C = (id, status, extra = {}) => ({ id, label: id, status, detail: '', ...extra });

test('decorateCheck: 配置结构 / 默认路由 / 缺 provider 为 blocker，缺凭据为 major', () => {
  assert.equal(decorateCheck(C('config.routes', 'fail')).severity, 'blocker');
  assert.equal(decorateCheck(C('config.defaultRoute', 'fail')).severity, 'blocker');
  assert.equal(decorateCheck(C('config.providers', 'fail')).severity, 'blocker');
  assert.equal(decorateCheck(C('config.credentials', 'fail')).severity, 'major');
  assert.equal(decorateCheck(C('config.credentials', 'fail')).code, 'missing_credentials');
});

test('decorateCheck: ok / skip 一律 info；下游 fail 是 TCP 不可达的 major', () => {
  assert.equal(decorateCheck(C('probe.ginka', 'ok')).severity, 'info');
  assert.equal(decorateCheck(C('downstream', 'skip')).severity, 'info');
  const d = decorateCheck(C('downstreamhttp://127.0.0.1:8791', 'fail', { detail: 'TCP 不可达' }));
  assert.equal(d.severity, 'major');
  assert.equal(d.code, 'downstream_tcp');
});

test('decorateCheck: producer 显式给的 severity / transient / code 保留', () => {
  const w = decorateCheck(C('probe.x', 'warn', { severity: 'minor', transient: true, code: 'probe_rate_limited', httpStatus: 429 }));
  assert.equal(w.severity, 'minor');
  assert.equal(w.transient, true);
  assert.equal(w.code, 'probe_rate_limited');
  assert.equal(w.provider, 'x'); // 从 id 自动补
});

test('defaultSeverity: 429/5xx 降级、路由异常跳过是 minor', () => {
  assert.equal(defaultSeverity(C('probe.x', 'fail')).severity, 'major');
  assert.equal(defaultSeverity(C('route.pool-main', 'warn')).severity, 'minor');
  assert.equal(defaultSeverity(C('accounts.checkin', 'warn')).severity, 'minor');
  assert.equal(defaultSeverity(C('host.disk', 'fail')).severity, 'major');
});

test('buildSummary: 旧四值计数保留，严重度只统计 warn/fail 项', () => {
  const checks = [
    C('a', 'ok'), C('b', 'skip'),
    C('c', 'warn', { severity: 'minor', transient: true }),
    C('d', 'fail', { severity: 'blocker' }),
    C('e', 'fail', { severity: 'major' }),
  ];
  const s = buildSummary(checks);
  assert.equal(s.ok, 1); assert.equal(s.skip, 1); assert.equal(s.warn, 1); assert.equal(s.fail, 2);
  assert.equal(s.blocker, 1); assert.equal(s.major, 1); assert.equal(s.minor, 1); assert.equal(s.info, 0);
});

const routesUsable = { 'pool-main': { usableNow: true, recoverableToday: true } };

const baseChecks = () => [
  C('config.providers', 'ok'), C('config.credentials', 'ok'),
  C('route.pool-main', 'ok'), C('e2e', 'ok'),
];

test('verdict: 默认路由可用、无 blocker → ready', () => {
  const v = buildVerdict({ checks: baseChecks(), routeUsability: routesUsable, defaultRoute: 'pool-main' });
  assert.equal(v.level, 'ready');
  assert.equal(v.usableNow, true);
  assert.equal(v.recoverableToday, true);
});

test('verdict: 有 blocker → down，即使路线看起来可用', () => {
  const checks = [...baseChecks(), C('config.providers', 'fail')];
  const v = buildVerdict({ checks, routeUsability: routesUsable, defaultRoute: 'pool-main' });
  assert.equal(v.level, 'down');
  assert.deepEqual(v.blockers, ['config.providers']);
});

test('verdict: e2e 失败但可恢复/临时 → degraded；不可恢复 → down', () => {
  const rec = [...baseChecks().filter((c) => c.id !== 'e2e'), C('e2e', 'fail', { recoverableToday: true, transient: true })];
  assert.equal(buildVerdict({ checks: rec, routeUsability: routesUsable, defaultRoute: 'pool-main' }).level, 'degraded');
  const hard = [...baseChecks().filter((c) => c.id !== 'e2e'), C('e2e', 'fail')];
  assert.equal(buildVerdict({ checks: hard, routeUsability: routesUsable, defaultRoute: 'pool-main' }).level, 'down');
});

test('verdict: 默认路由当前不可用但今日可恢复 → degraded；完全不可用 → down', () => {
  const cooling = { 'pool-main': { usableNow: false, recoverableToday: true } };
  const v1 = buildVerdict({ checks: baseChecks().filter((c) => c.id !== 'e2e'), routeUsability: cooling, defaultRoute: 'pool-main' });
  assert.equal(v1.level, 'degraded');
  assert.equal(v1.usableNow, false);
  assert.equal(v1.recoverableToday, true);
  const dead = { 'pool-main': { usableNow: false, recoverableToday: false } };
  assert.equal(buildVerdict({ checks: baseChecks().filter((c) => c.id !== 'e2e'), routeUsability: dead, defaultRoute: 'pool-main' }).level, 'down');
});

test('verdict: 配置读不出来 / 拿不到路线状态 → unknown，不默认说可用', () => {
  const cfgFail = [C('config', 'fail')];
  assert.equal(buildVerdict({ checks: cfgFail, routeUsability: routesUsable, defaultRoute: 'pool-main' }).level, 'unknown');
  const v2 = buildVerdict({ checks: baseChecks().filter((c) => c.id !== 'e2e'), routeUsability: null, defaultRoute: 'pool-main' });
  assert.equal(v2.level, 'unknown');
});

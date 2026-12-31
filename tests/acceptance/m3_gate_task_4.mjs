// Gate-Cmd: node --test tests/acceptance/m3_gate_task_4.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiService } from '../../lib/ui-data.mjs';
import { createSelfcheck, BEIJING_OFFSET_MS } from '../../lib/selfcheck.mjs';

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') { const v = headers.get(name); return v === null ? undefined : v; }
  if (Array.isArray(headers)) {
    for (const pair of headers) if (String(pair[0]).toLowerCase() === name.toLowerCase()) return pair[1];
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name.toLowerCase()) return v;
  return undefined;
}

function jsonRes(obj, status = 200, extraHeaders = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json', ...extraHeaders }),
    json: async () => obj,
    text: async () => JSON.stringify(obj),
  };
}

function fakeUiFetch(calls, overrides = {}) {
  return async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: init.headers, method: init.method || 'GET' });
    if (overrides[u]) return overrides[u](url, init);
    if (u.endsWith('/login')) return jsonRes({}, 200, { 'set-cookie': 'wb=1; path=/' });
    if (u.includes('/codebuddyFE/models')) return jsonRes({ models: [{ id: 'wb-model' }] });
    if (u.includes('/codebuddyFE/billing/status')) return jsonRes({ accounts: [{ userId: 'wb-user', available: 100 }] });
    if (u.endsWith('/v1/models')) return jsonRes({ data: [{ id: 'doubao-model' }] });
    if (u.endsWith('/admin/balances')) return jsonRes({ slots: [{ slot: 1, loggedIn: true, remaining: 500 }] });
    if (u.endsWith('/admin/usage?days=7')) return jsonRes({ days: 7, total: 5, ok: 4, errors: 1 });
    if (u.endsWith('/admin/models')) return jsonRes({ count: 1, models: [{ id: 'm1', name: 'M1' }], generatedAt: '2026-01-01T00:00:00.000Z' });
    return jsonRes({}, 404);
  };
}

test('task4: ui-data keeps doubao.models/slots and adds usage/catalog with x-api-key and caching', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-ui-data-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const calls = [];
  const fetchImpl = fakeUiFetch(calls);
  const origFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = origFetch; });
  const svc = createUiService({
    getCfg: () => ({ providers: { doubao: { apiKey: 'db-key-123', baseUrl: 'http://127.0.0.1:8791' } }, routes: {} }),
    describeRoutes: () => ({}),
    isGinkaExhausted: () => false,
    stateDir,
    wbBase: 'http://wb.test',
    dbBase: 'http://db.test',
    getSelfcheck: () => null,
    fetchImpl,
  });
  const data = await svc.data();
  assert.deepEqual(data.doubao.models, [{ id: 'doubao-model' }]);
  assert.deepEqual(data.doubao.slots, [{ slot: 1, loggedIn: true, remaining: 500 }]);
  assert.deepEqual(data.doubao.usage, { days: 7, total: 5, ok: 4, errors: 1 });
  assert.deepEqual(data.doubao.catalog, { count: 1, models: [{ id: 'm1', name: 'M1' }], generatedAt: '2026-01-01T00:00:00.000Z' });

  const usageCalls = calls.filter((c) => c.url.endsWith('/admin/usage?days=7'));
  const catalogCalls = calls.filter((c) => c.url.endsWith('/admin/models'));
  assert.equal(usageCalls.length, 1, 'usage fetched once');
  assert.equal(catalogCalls.length, 1, 'catalog fetched once');
  assert.equal(getHeader(usageCalls[0].headers, 'x-api-key'), 'db-key-123');
  assert.equal(getHeader(catalogCalls[0].headers, 'x-api-key'), 'db-key-123');

  // 第二次 data() 命中缓存，不重复回源
  const data2 = await svc.data();
  assert.deepEqual(data2.doubao.usage, data.doubao.usage);
  assert.equal(calls.filter((c) => c.url.endsWith('/admin/usage?days=7')).length, 1);
  assert.equal(calls.filter((c) => c.url.endsWith('/admin/models')).length, 1);
});

test('task4: ui-data usage/catalog failures fall back to safe defaults', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-ui-data-fallback-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const calls = [];
  const overrides = {
    'http://db.test/admin/usage?days=7': () => { throw new TypeError('usage down'); },
    'http://db.test/admin/models': () => jsonRes({ error: 'boom' }, 500),
  };
  const fetchImpl = fakeUiFetch(calls, overrides);
  const origFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  t.after(() => { globalThis.fetch = origFetch; });
  const svc = createUiService({
    getCfg: () => ({ providers: { doubao: { apiKey: 'db-key-123', baseUrl: 'http://127.0.0.1:8791' } }, routes: {} }),
    describeRoutes: () => ({}),
    isGinkaExhausted: () => false,
    stateDir,
    wbBase: 'http://wb.test',
    dbBase: 'http://db.test',
    getSelfcheck: () => null,
    fetchImpl,
  });
  const data = await svc.data();
  assert.deepEqual(data.doubao.usage, { days: 7, total: 0, ok: 0, errors: 0 });
  assert.deepEqual(data.doubao.catalog, { count: 0, models: [] });
  assert.deepEqual(data.doubao.models, [{ id: 'doubao-model' }]);
  assert.deepEqual(data.doubao.slots, [{ slot: 1, loggedIn: true, remaining: 500 }]);
});

function bjTs(y, mo, d, h = 9, mi = 0) {
  return Date.UTC(y, mo - 1, d, h, mi) - BEIJING_OFFSET_MS;
}

async function runSelfcheckWithDoubao(doubao, stateDir) {
  const cfg = {
    defaultRoute: 'r',
    providers: {},
    routes: { r: { chain: [{ provider: 'doubao', model: 'm' }] } },
  };
  const sc = createSelfcheck({
    getCfg: () => cfg,
    describeRoutes: () => ({ r: [{ provider: 'doubao', model: 'm', skip: null }] }),
    stateDir,
    collectUiData: async () => ({
      workbuddy: { accounts: [] },
      doubao,
      loomy: { accounts: [] },
      minimax: { accounts: [] },
      checkin: { at: '2026-12-30T09:00:00', queue: [] },
    }),
    fetchImpl: async () => jsonRes({}, 404),
    tcpProbe: async () => ({ ok: false }),
    now: () => bjTs(2026, 12, 30, 9, 0),
  });
  const report = await sc.run({ probe: false, repair: false });
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  return { report, byId };
}

test('task4: selfcheck accounts.doubao detail/extra extension keeps status, summary and check ids unchanged', async (t) => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-selfcheck-m3-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));

  const a = await runSelfcheckWithDoubao({
    models: [],
    slots: [
      { slot: 1, loggedIn: true, remaining: 500 },
      { slot: 2, loggedIn: false, remaining: null },
    ],
    usage: { days: 7, total: 12, ok: 10, errors: 2, extra: 'ignored' },
  }, stateDir);
  const acctIds = a.report.checks.map((c) => c.id).filter((id) => id.startsWith('accounts.'));
  assert.deepEqual(acctIds.sort(), ['accounts.checkin', 'accounts.doubao', 'accounts.loomy', 'accounts.minimax', 'accounts.workbuddy'].sort(), 'no new account check ids');
  const ckA = a.byId['accounts.doubao'];
  assert.equal(ckA.status, 'ok');
  assert.ok(ckA.detail.includes('1 个已登录，积分合计 500'), `detail=${ckA.detail}`);
  assert.ok(ckA.detail.includes('（slot1:500，slot2:未登录）'), `detail=${ckA.detail}`);
  assert.deepEqual(ckA.doubaoSlots.map((x) => ({ slot: x.slot, loggedIn: x.loggedIn, remaining: x.remaining })), [
    { slot: 1, loggedIn: true, remaining: 500 },
    { slot: 2, loggedIn: false, remaining: null },
  ]);
  assert.deepEqual(ckA.doubaoUsage, { days: 7, total: 12, ok: 10, errors: 2 });
  assert.equal(Object.prototype.hasOwnProperty.call(a.report, 'summary'), true);
  for (const k of ['ok', 'warn', 'fail', 'skip']) assert.equal(typeof a.report.summary[k], 'number', `summary.${k}`);

  const b = await runSelfcheckWithDoubao({
    models: [],
    slots: [
      { slot: 1, loggedIn: false, remaining: null },
      { slot: 2, loggedIn: true, remaining: null },
    ],
  }, stateDir);
  const ckB = b.byId['accounts.doubao'];
  assert.equal(ckB.status, 'ok', 'one logged in slot keeps OK');
  assert.ok(ckB.detail.includes('1 个已登录，积分合计 0'), `detail=${ckB.detail}`);
  assert.ok(ckB.detail.includes('slot1:未登录'), `detail=${ckB.detail}`);
  assert.match(ckB.detail, /slot2:\?/, `detail=${ckB.detail}`);
  assert.equal(ckB.doubaoUsage, undefined, 'no doubaoUsage when usage absent');

  const c = await runSelfcheckWithDoubao({
    models: [],
    slots: [{ slot: 1, loggedIn: false, remaining: null }],
  }, stateDir);
  const ckC = c.byId['accounts.doubao'];
  assert.equal(ckC.status, 'warn', 'no logged in stays WARN');
  assert.ok(ckC.detail.includes('没有已登录槽位'), `detail=${ckC.detail}`);
  assert.ok(ckC.detail.includes('（slot1:未登录）'), `detail=${ckC.detail}`);
});

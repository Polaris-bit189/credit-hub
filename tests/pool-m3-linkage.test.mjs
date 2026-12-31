import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUiService } from '../lib/ui-data.mjs';
import { createSelfcheck } from '../lib/selfcheck.mjs';

function jsonResp(status, obj) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => 'application/json' }, json: async () => obj };
}
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'pool-m3-linkage-')); }

test('ui-data: doubao 保留 models/slots，新增 usage/catalog 摘要并带 x-api-key；旧字段不变', async () => {
  const dir = tmpDir();
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    calls.push({ url: u, headers: init.headers || {} });
    if (u.includes('127.0.0.1:8791/v1/models')) return jsonResp(200, { data: [{ id: 'm1', display_name: 'M1' }] });
    if (u.includes('127.0.0.1:8791/admin/balances')) return jsonResp(200, { slots: [{ slot: 1, loggedIn: true, remaining: 500 }] });
    if (u.includes('127.0.0.1:8791/admin/usage?days=7')) return jsonResp(200, { days: 7, total: 4, ok: 3, errors: 1, inputTokens: 10, outputTokens: 5, byModel: { m1: 4 } });
    if (u.includes('127.0.0.1:8791/admin/models')) return jsonResp(200, { count: 1, models: [{ id: 'm1', name: 'M1', available: true, slots: [1] }], generatedAt: '2026-12-31T00:00:00.000Z' });
    return jsonResp(503, {});
  };
  try {
    const svc = createUiService({
      getCfg: () => ({ providers: { doubao: { apiKey: 'pool-doubao-key' } } }),
      describeRoutes: () => ({}), isGinkaExhausted: () => false, stateDir: dir, fetchImpl,
    });
    const d = await svc.data();
    assert.deepEqual(d.doubao.models, [{ id: 'm1', display_name: 'M1' }]);
    assert.equal(d.doubao.slots[0].remaining, 500);
    assert.equal(d.doubao.usage.total, 4);
    assert.equal(d.doubao.usage.errors, 1);
    assert.equal(d.doubao.usage.byModel.m1, 4);
    assert.equal(d.doubao.catalog.count, 1);
    assert.equal(d.doubao.catalog.models[0].name, 'M1');
    const usageCall = calls.find((c) => c.url.includes('/admin/usage?days=7'));
    assert.ok(usageCall, 'ui-data must call /admin/usage?days=7');
    assert.equal(usageCall.headers['x-api-key'], 'pool-doubao-key');
    const catCall = calls.find((c) => c.url.includes('/admin/models'));
    assert.ok(catCall, 'ui-data must call /admin/models');
    assert.equal(catCall.headers['x-api-key'], 'pool-doubao-key');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ui-data: usage/catalog 失败时安全回退，不抛错、旧字段仍可用', async () => {
  const dir = tmpDir();
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('127.0.0.1:8791/v1/models')) return jsonResp(200, { data: [{ id: 'm1' }] });
    if (u.includes('127.0.0.1:8791/admin/balances')) return jsonResp(200, { slots: [] });
    if (u.includes('/admin/usage') || u.includes('/admin/models')) return jsonResp(500, {});
    return jsonResp(503, {});
  };
  try {
    const svc = createUiService({
      getCfg: () => ({ providers: { doubao: { apiKey: 'k' } } }),
      describeRoutes: () => ({}), isGinkaExhausted: () => false, stateDir: dir, fetchImpl,
    });
    const d = await svc.data();
    assert.deepEqual(d.doubao.usage, { days: 7, total: 0, ok: 0, errors: 0 });
    assert.deepEqual(d.doubao.catalog, { count: 0, models: [] });
    assert.deepEqual(d.doubao.models, [{ id: 'm1' }]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('selfcheck: accounts.doubao 明细扩展（槽位列表 + 用量摘要），旧 detail 前缀与 status 不变', async () => {
  const dir = tmpDir();
  const cfg = {
    defaultRoute: 'pool-main',
    providers: {
      workbuddy: { type: 'anthropic', baseUrl: 'http://127.0.0.1:3088/codebuddy/anthropic', apiKey: 'w' },
      doubao: { type: 'anthropic', baseUrl: 'http://127.0.0.1:8791', apiKey: 'd' },
      loomy: { type: 'openai', baseUrl: 'https://loomyad.xunfei.cn/api/v1', apiKey: 'l', accountsKind: 'loomy' },
      minimax: { type: 'anthropic', baseUrl: 'https://agent.minimax.cn/mavis/api/v1/llm', apiKey: 'm', accountsKind: 'minimax' },
    },
    routes: { 'pool-main': { chain: [{ provider: 'workbuddy', model: 'm3' }, { provider: 'doubao', model: 'm4' }] } },
  };
  const uiData = {
    workbuddy: { accounts: [{ userId: 'u1', available: 100 }] },
    doubao: {
      slots: [{ slot: 1, loggedIn: true, remaining: 500 }, { slot: 2, loggedIn: false, remaining: 0 }],
      usage: { days: 7, total: 4, ok: 3, errors: 1, byModel: { m1: 4 } },
      catalog: { count: 1, models: [] },
    },
    loomy: { accounts: [] }, minimax: { accounts: [] },
    checkin: { at: '2026-12-30T11:37:35', queue: [] },
  };
  try {
    const sc = createSelfcheck({
      getCfg: () => cfg, describeRoutes: () => ({}), stateDir: dir,
      collectUiData: async () => uiData, tcpProbe: async () => ({ ok: true }),
      fetchImpl: async () => ({ status: 200, ok: true }), now: () => Date.UTC(2026, 11, 31, 1, 0),
    });
    const report = await sc.run({});
    const c = report.checks.find((x) => x.id === 'accounts.doubao');
    assert.ok(c);
    assert.equal(c.status, 'ok');
    assert.match(c.detail, /1 个已登录，积分合计 500/);
    assert.match(c.detail, /slot1:500/);
    assert.match(c.detail, /slot2:未登录/);
    assert.equal(c.doubaoSlots.length, 2);
    assert.equal(c.doubaoSlots[0].slot, 1);
    assert.equal(c.doubaoSlots[1].loggedIn, false);
    assert.deepEqual(c.doubaoUsage, { days: 7, total: 4, ok: 3, errors: 1 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('ui-data: usage/catalog 失败回退不写入缓存，下游恢复后下一次 data() 立即重试', async () => {
  const dir = tmpDir();
  let fail = true;
  let usageCalls = 0;
  let catalogCalls = 0;
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('127.0.0.1:8791/v1/models')) return jsonResp(200, { data: [{ id: 'm1' }] });
    if (u.includes('127.0.0.1:8791/admin/balances')) return jsonResp(200, { slots: [] });
    if (u.includes('/admin/usage?days=7')) {
      usageCalls += 1;
      if (fail) throw new TypeError('usage down');
      return jsonResp(200, { days: 7, total: 2, ok: 2, errors: 0 });
    }
    if (u.includes('/admin/models')) {
      catalogCalls += 1;
      if (fail) return jsonResp(500, {});
      return jsonResp(200, { count: 1, models: [{ id: 'm1' }] });
    }
    return jsonResp(503, {});
  };
  try {
    const svc = createUiService({
      getCfg: () => ({ providers: { doubao: { apiKey: 'k' } } }),
      describeRoutes: () => ({}), isGinkaExhausted: () => false, stateDir: dir, fetchImpl,
    });
    const d1 = await svc.data();
    assert.deepEqual(d1.doubao.usage, { days: 7, total: 0, ok: 0, errors: 0 });
    assert.deepEqual(d1.doubao.catalog, { count: 0, models: [] });
    fail = false;
    const d2 = await svc.data();
    assert.equal(d2.doubao.usage.total, 2);
    assert.equal(d2.doubao.catalog.count, 1);
    assert.equal(usageCalls, 2, 'failed usage must not be cached');
    assert.equal(catalogCalls, 2, 'failed catalog must not be cached');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

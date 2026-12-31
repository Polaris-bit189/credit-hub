import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authorized, matchedApiKey } from '../lib/http-util.mjs';
import { planAttempts } from '../lib/failover.mjs';
import { runDoctor } from '../lib/doctor.mjs';

const req = (key) => ({ headers: { 'x-api-key': key } });

test('authorized: 单 poolApiKey 与 poolApiKeys 数组都认；未知 key 拒绝', () => {
  const cfg = { poolApiKey: 'main', poolApiKeys: ['u1', 'u2'] };
  assert.equal(authorized(cfg, req('main')), true);
  assert.equal(authorized(cfg, req('u1')), true);
  assert.equal(authorized(cfg, req('u2')), true);
  assert.equal(authorized(cfg, req('nope')), false);
  assert.equal(authorized(cfg, req('')), false);
  assert.equal(authorized({}, req('x')), false);
  assert.equal(matchedApiKey(cfg, req('u1')).kind, 'multi');
  assert.equal(matchedApiKey(cfg, req('main')).kind, 'primary');
  assert.equal(matchedApiKey(cfg, req('nope')), null);
});

test('planAttempts paidOnly: 跳过免费/账号池 provider，只留付费兜底', () => {
  const cfg = {
    providers: {
      ginka_free: { apiKey: 'k', tier: 'free' },
      loomy: { apiKey: 'k', accountsKind: 'loomy' },
      paid: { apiKey: 'k', placeholder: true, baseUrl: 'https://x', model: 'm' },
    },
    routes: {
      all: { chain: [{ provider: 'ginka_free' }, { provider: 'loomy' }, { provider: 'paid' }] },
      paid: { paidOnly: true, chain: [{ provider: 'ginka_free' }, { provider: 'loomy' }, { provider: 'paid' }] },
    },
  };
  const all = planAttempts(cfg, 'all', { cooldownUntil: () => null });
  assert.deepEqual(all.attempts.map((e) => e.provider), ['ginka_free', 'loomy', 'paid']);
  const paid = planAttempts(cfg, 'paid', { cooldownUntil: () => null });
  assert.deepEqual(paid.attempts.map((e) => e.provider), ['paid']);
  assert.ok(paid.hardSkipped.some((s) => s.provider === 'ginka_free' && s.reason === 'paid_only'));
});

test('runDoctor: 合法配置 exit 0 并输出路由/别名/鉴权', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-doctor-'));
  try {
    const configPath = path.join(dir, 'config.json');
    const cfg = {
      poolApiKey: 'k',
      poolApiKeys: ['u1'],
      defaultRoute: 'main',
      providers: { p: { type: 'anthropic', apiKey: 'x', model: 'm' } },
      routes: { main: { description: 'm', chain: [{ provider: 'p', model: 'm' }] } },
    };
    fs.writeFileSync(configPath, JSON.stringify(cfg), 'utf8');
    const lines = [];
    const code = runDoctor({ configPath, dataDir: dir, log: (s) => lines.push(s) });
    assert.equal(code, 0);
    const text = lines.join('\n');
    assert.match(text, /defaultRoute = main/);
    assert.match(text, /poolApiKeys 1 个/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('runDoctor: 配置损坏 exit 1；无 API key exit 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-doctor-'));
  try {
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{not json', 'utf8');
    assert.equal(runDoctor({ configPath: bad, dataDir: dir, log: () => {} }), 1);
    const nokey = path.join(dir, 'nokey.json');
    fs.writeFileSync(nokey, JSON.stringify({ defaultRoute: 'main', providers: { p: { apiKey: 'x' } }, routes: { main: { chain: [{ provider: 'p' }] } } }), 'utf8');
    assert.equal(runDoctor({ configPath: nokey, dataDir: dir, log: () => {} }), 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

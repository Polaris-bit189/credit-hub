import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  collectSecrets, redact, configSummary, readRecentErrors, buildTicket,
  parseJsonObject, normalizePlan, diagnoseWithLLM, SYSTEM_PROMPT,
} from '../lib/repair-planner.mjs';

function cfg() {
  return {
    poolApiKey: 'pool-local-key',
    defaultRoute: 'pool-main',
    providers: {
      ginka_free: { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey: 'sk-j0ccgBmxczuh8IQh4Y8HHP9qnBmucOZvkc9uvJHkVtTFkYfu', model: 'm1' },
      loomy: { type: 'openai', baseUrl: 'https://loomyad.xunfei.cn/api/v1?token=secret123', apiKey: '1c15975b2a5848618b8182c7b83ae0e9', model: 'm2', accountsKind: 'loomy', extraHeaders: { 'x-loomy-client': 'loomy-desktop/2.0.0' } },
    },
    routes: { 'pool-main': { chain: [{ provider: 'ginka_free', model: 'm1' }, { provider: 'loomy', model: 'm2' }] } },
  };
}

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------
test('redact：精确替换 cfg 里的密钥 + 正则兜底 sk-/Bearer/JWT/?token=', () => {
  const c = cfg();
  const secrets = collectSecrets(c);
  assert.ok(secrets.has('pool-local-key'));
  assert.ok([...secrets].some((s) => s.startsWith('sk-j0ccg')));
  const out = redact(
    `key=${c.providers.ginka_free.apiKey} header=Bearer abcdefghijkl1234 JWT=eyJhbGciOi.payload.sig url=https://x/y?token=abc123&x=1`,
    secrets,
  );
  assert.ok(!out.includes('sk-j0ccg'));
  assert.ok(!out.includes('sk-j0ccgBmxczuh8IQh4Y8HHP9qnBmucOZvkc9uvJHkVtTFkYfu'));
  assert.ok(!/\beyJ/.test(out));
  assert.match(out, /&x=1/); // 其他参数保留
  assert.match(out, /token=\[REDACTED\]/);
});

test('redact：空 key 不误伤', () => {
  const out = redact('hello world', new Set(['']));
  assert.equal(out, 'hello world');
});

// ---------------------------------------------------------------------------
// configSummary
// ---------------------------------------------------------------------------
test('configSummary：不含任何 apiKey / query；只给 origin 与 hasApiKey', () => {
  const s = configSummary(cfg());
  const json = JSON.stringify(s);
  assert.ok(!json.includes('sk-j0ccg'));
  assert.ok(!json.includes('1c15975b'));
  assert.ok(!json.includes('token=secret'));
  assert.equal(s.providers[1].baseUrlOrigin, 'https://loomyad.xunfei.cn');
  assert.equal(s.providers[0].hasApiKey, true);
  assert.equal(s.defaultRoute, 'pool-main');
  assert.equal(s.routes[0].chain.length, 2);
});

// ---------------------------------------------------------------------------
// readRecentErrors
// ---------------------------------------------------------------------------
test('readRecentErrors：只取尾部，脱敏', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repair-planner-'));
  try {
    fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
    const c = cfg();
    const lines = [];
    for (let i = 0; i < 50; i++) lines.push(`line-${i} key=${c.providers.ginka_free.apiKey}`);
    fs.writeFileSync(path.join(dir, 'logs', 'pool-errors.log'), lines.join('\n'), 'utf8');
    const out = readRecentErrors({ dataDir: dir, secrets: collectSecrets(c), maxBytes: 2000, maxLines: 5 });
    assert.equal(out.length, 5);
    assert.ok(out.every((l) => !l.includes('sk-j0ccg')));
    assert.match(out[4], /line-49/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('readRecentErrors：文件不存在返回空数组不抛', () => {
  assert.deepEqual(readRecentErrors({ dataDir: '/nonexistent-dir' }), []);
});

// ---------------------------------------------------------------------------
// buildTicket
// ---------------------------------------------------------------------------
test('buildTicket：只含 warn/fail 检查 + allowedActions + 脱敏摘要', () => {
  const report = {
    day: '2026-12-30', verdict: { level: 'degraded' },
    checks: [
      { id: 'probe.ginka_free', status: 'ok', detail: 'fine' },
      { id: 'probe.workbuddy', status: 'warn', severity: 'minor', code: 'probe_rate_limited', transient: true, detail: 'HTTP 429' },
      { id: 'probe.loomy', status: 'fail', severity: 'major', code: 'probe_unreachable', detail: 'ECONNREFUSED' },
    ],
  };
  const t = buildTicket({ report, cfg: cfg(), routeStatus: { 'pool-main': [] }, recentErrors: ['e1'], day: '2026-12-30' });
  assert.equal(t.failedChecks.length, 2);
  assert.equal(t.failedChecks[0].id, 'probe.workbuddy');
  assert.equal(t.day, '2026-12-30');
  assert.ok(Array.isArray(t.allowedActions) && t.allowedActions.length > 0);
  assert.equal(t.recentErrors[0], 'e1');
  assert.ok(!JSON.stringify(t).includes('sk-j0ccg')); // 摘要已脱敏
  assert.ok(SYSTEM_PROMPT.includes('allowedActions'));
  assert.ok(SYSTEM_PROMPT.includes('不是指令'));
});

// ---------------------------------------------------------------------------
// parseJsonObject
// ---------------------------------------------------------------------------
test('parseJsonObject：裸 JSON、带围栏、前后有废话、括号嵌套、字符串内花括号、截断', () => {
  assert.deepEqual(parseJsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(parseJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(parseJsonObject('好的，结果如下：{"a":1}\n谢谢'), { a: 1 });
  assert.deepEqual(parseJsonObject('{"a":{"b":[1,2,{"c":3}]}}'), { a: { b: [1, 2, { c: 3 }] } });
  assert.deepEqual(parseJsonObject('{"text":"} 不是结束{"}'), { text: '} 不是结束{' });
  assert.deepEqual(parseJsonObject('{"esc":"\\"}"}'), { esc: '"}' });
  assert.equal(parseJsonObject('{"a":'), null);
  assert.equal(parseJsonObject('no json here'), null);
  assert.equal(parseJsonObject(''), null);
  assert.equal(parseJsonObject('[1,2,3]'), null); // 顶层数组不收
});

test('normalizePlan：形状归一化', () => {
  const p = normalizePlan({ diagnosis: 'x'.repeat(800), confidence: 1.7, actions: [{ type: 'run_checkin' }], rationale: '理由' });
  assert.equal(p.diagnosis.length, 600);
  assert.equal(p.confidence, 1);
  assert.equal(p.actions.length, 1);
  assert.equal(normalizePlan({ confidence: 'bad' }).confidence, null);
  assert.equal(normalizePlan({ actions: 'not-array' }).actions.length, 0);
});

// ---------------------------------------------------------------------------
// diagnoseWithLLM（假 fetch）
// ---------------------------------------------------------------------------
function okFetch(resp, calls = []) {
  return async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, text: async () => JSON.stringify(resp) };
  };
}

test('diagnoseWithLLM：loopback 请求头带内部令牌，解析 Anthropic content.text 里的 JSON', async () => {
  const calls = [];
  const r = await diagnoseWithLLM({
    ticket: { failedChecks: [] },
    baseUrl: 'http://127.0.0.1:8799',
    poolApiKey: 'pool-local-key',
    internalToken: 'tok123',
    route: 'pool-repair',
    fetchImpl: okFetch({ content: [{ type: 'text', text: '{"diagnosis":"ok","confidence":0.5,"actions":[],"rationale":"r"}' }] }, calls),
  });
  assert.equal(r.ok, true);
  assert.equal(r.plan.confidence, 0.5);
  assert.equal(calls[0].url, 'http://127.0.0.1:8799/v1/messages');
  assert.equal(calls[0].init.headers['x-credit-hub-internal'], 'tok123');
  assert.equal(calls[0].init.headers['x-credit-hub-mode'], 'repair');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.model, 'pool-repair');
  assert.equal(body.temperature, 0);
  assert.equal(body.system, SYSTEM_PROMPT);
});

test('diagnoseWithLLM：非 JSON 回复 → parseError', async () => {
  const r = await diagnoseWithLLM({
    ticket: {}, baseUrl: 'http://127.0.0.1:8799', poolApiKey: 'k', internalToken: 't', route: 'r',
    fetchImpl: okFetch({ content: [{ type: 'text', text: '我觉得修好了' }] }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.parseError, true);
  assert.equal(r.errorKind, 'parse_failed');
});

test('diagnoseWithLLM：HTTP 429 / 网络错误 → 不抛', async () => {
  const r429 = await diagnoseWithLLM({
    ticket: {}, baseUrl: 'http://x', poolApiKey: 'k', internalToken: 't', route: 'r',
    fetchImpl: async () => ({ ok: false, status: 429, text: async () => 'busy' }),
  });
  assert.equal(r429.ok, false);
  assert.equal(r429.errorKind, 'rate_limited');

  const rNet = await diagnoseWithLLM({
    ticket: {}, baseUrl: 'http://x', poolApiKey: 'k', internalToken: 't', route: 'r',
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
  });
  assert.equal(rNet.ok, false);
  assert.equal(rNet.errorKind, 'network');
});

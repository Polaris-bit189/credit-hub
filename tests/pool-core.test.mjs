import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

import { createConfigStore, validateConfig } from '../lib/config.mjs';
import { createHealth, COOLDOWN_SECONDS } from '../lib/health.mjs';
import { inWindow, skipReason, planAttempts, classifyUpstreamError, isExhaustible, isExhaustedError, retries401OnRefresh, parseRetryAfter } from '../lib/failover.mjs';
import { createDailyMark, beijingDay } from '../lib/daily-mark.mjs';
import { sendUpstream, pipeUpstreamResponse } from '../lib/upstream.mjs';
import { authorized, requestKey, maskKey } from '../lib/http-util.mjs';
import { createLogger } from '../lib/logger.mjs';
import { estimateTokens, estimateRequestTokens } from '../lib/tokens.mjs';

function tmpFile(name, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-core-'));
  const file = path.join(dir, name);
  if (content !== undefined) fs.writeFileSync(file, content, 'utf8');
  return { dir, file };
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------
test('validateConfig: 合法配置原样返回；缺 routes / chain 非数组 / defaultRoute 不存在都抛错', () => {
  const ok = { defaultRoute: 'r', routes: { r: { chain: [{ provider: 'p' }] } } };
  assert.equal(validateConfig(ok), ok);
  assert.throws(() => validateConfig(null), /根必须是对象/);
  assert.throws(() => validateConfig({}), /缺少 routes/);
  assert.throws(() => validateConfig({ routes: { r: { chain: 'x' } } }), /chain 必须是数组/);
  assert.throws(() => validateConfig({ defaultRoute: 'nope', routes: {} }), /defaultRoute/);
  assert.throws(() => validateConfig({ routes: {}, timeouts: { headersMs: -1 } }), /timeouts\.headersMs/);
});

test('createConfigStore: 读盘带缓存，文件变化后自动重读；save 原子写回', () => {
  const { dir, file } = tmpFile('config.json', JSON.stringify({ routes: { r: { chain: [] } } }));
  try {
    const store = createConfigStore(file);
    const a = store.load();
    assert.equal(store.load(), a); // 同一对象（命中缓存）
    fs.writeFileSync(file, JSON.stringify({ routes: { r: { chain: [{ provider: 'x' }] } } }), 'utf8');
    const b = store.load();
    assert.notEqual(b, a);
    assert.equal(b.routes.r.chain.length, 1);

    b.routes.r.chain.push({ provider: 'y' });
    store.save(b);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).routes.r.chain.length, 2);
    assert.equal(store.load().routes.r.chain.length, 2);
    assert.throws(() => store.save({ routes: { r: { chain: 'x' } } }), /chain/); // 非法配置不落盘
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('createConfigStore: update(fn) 读-改-校验-写 + onChange 订阅（不再漏缓存失效）', () => {
  const { dir, file } = tmpFile('config.json', JSON.stringify({ routes: { r: { chain: [{ provider: 'x' }] } } }));
  try {
    const store = createConfigStore(file);
    let notified = 0;
    store.onChange(() => { notified++; });

    store.update((draft) => {
      draft.routes.r.chain.push({ provider: 'y' });
    });
    assert.equal(notified, 1, 'update 后应通知一次');
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).routes.r.chain.length, 2);

    // 直接 save 也要通知
    store.save(store.load());
    assert.equal(notified, 2);

    // fn 抛错 → 不写盘、不通知
    let threw = false;
    try {
      store.update(() => { throw new Error('abort'); });
    } catch { threw = true; }
    assert.equal(threw, true);
    assert.equal(notified, 2, 'update 抛错不通知');

    // 取消订阅后不再通知
    const off = store.onChange(() => { notified++; });
    off();
    store.save(store.load());
    assert.equal(notified, 3, '仅保留第一个订阅者，取消的不再触发');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// failover
// ---------------------------------------------------------------------------
test('inWindow: 日间窗口 / 跨零点 / 缺省放行', () => {
  const at = (h, m) => new Date(2026, 0, 1, h, m);
  assert.equal(inWindow(['08:30', '23:00'], at(12, 0)), true);
  assert.equal(inWindow(['08:30', '23:00'], at(23, 0)), false);
  assert.equal(inWindow(['08:30', '23:00'], at(8, 29)), false);
  assert.equal(inWindow(['23:00', '06:00'], at(2, 0)), true);
  assert.equal(inWindow(['23:00', '06:00'], at(12, 0)), false);
  assert.equal(inWindow(null, at(3, 0)), true);
});

test('skipReason: no_provider / no_apiKey / outside_window / exhausted / cooldown', () => {
  const cfg = {
    providers: { ginka_free: { apiKey: 'k' }, nokey: {}, p: { apiKey: 'k' } },
    routes: {},
  };
  const base = { now: new Date(2026, 0, 1, 12, 0) };
  assert.equal(skipReason(cfg, { provider: 'missing' }, base), 'no_provider');
  assert.equal(skipReason(cfg, { provider: 'nokey' }, base), 'no_apiKey');
  assert.equal(skipReason(cfg, { provider: 'p', window: ['08:30', '23:00'] }, base), null);
  assert.equal(skipReason(cfg, { provider: 'p', window: ['23:00', '23:30'] }, base), 'outside_window');

  const ctx = { ...base, isExhausted: () => true, cooldownUntil: () => null };
  assert.equal(skipReason(cfg, { provider: 'ginka_free' }, ctx), 'exhausted');
  assert.equal(skipReason(cfg, { provider: 'p' }, ctx), null); // 只有 exhaustible 的 provider 才看当日标记

  const ctx2 = { ...base, cooldownUntil: (p) => (p === 'p' ? Date.now() + 1000 : null) };
  assert.equal(skipReason(cfg, { provider: 'p' }, ctx2), 'cooldown');
  // 上下文容量预判：entry 或 provider 配了 maxContextTokens 且估算超限 → context_limited（先于冷却判断）
  const cfg3 = { providers: { p: { apiKey: 'k', maxContextTokens: 1000 } }, routes: {} };
  assert.equal(skipReason(cfg3, { provider: 'p' }, { ...base, estimatedTokens: 500 }), null);
  assert.equal(skipReason(cfg3, { provider: 'p' }, { ...base, estimatedTokens: 1001 }), 'context_limited');
  assert.equal(skipReason(cfg3, { provider: 'p' }, { ...base, estimatedTokens: 1001, cooldownUntil: () => Date.now() + 1000 }), 'cooldown'); // 冷却判定在前
  assert.equal(skipReason(cfg, { provider: 'p', maxContextTokens: 10 }, { ...base, estimatedTokens: 11 }), 'context_limited');
  assert.equal(skipReason(cfg, { provider: 'p' }, { ...base, estimatedTokens: 999999 }), null); // 未配置上限则不限制
  // 运行时学到的上限（contextLimit 回调）优先于静态配置里更大的值
  assert.equal(skipReason(cfg3, { provider: 'p' }, { ...base, estimateTokens: 1500, contextLimit: () => 1000 }), 'context_limited');
  assert.equal(skipReason(cfg3, { provider: 'p' }, { ...base, estimateTokens: 900, contextLimit: () => 1000 }), null);
  assert.equal(isExhaustible('p', {}), false);
  assert.equal(isExhaustible('p', { exhaustOn429: true }), true);
  assert.equal(isExhaustible('ginka_free', {}), true);
});

test('retries401OnRefresh: 默认 minimax 账号池才 401 刷新重试；refreshOn401 显式覆盖', () => {
  assert.equal(retries401OnRefresh('minimax', {}), true);
  assert.equal(retries401OnRefresh('p', { accountsKind: 'minimax' }), true);
  assert.equal(retries401OnRefresh('loomy', { accountsKind: 'loomy' }), false);
  assert.equal(retries401OnRefresh('p', {}), false);
  // 显式标志优先于名字
  assert.equal(retries401OnRefresh('loomy', { accountsKind: 'loomy', refreshOn401: true }), true);
  assert.equal(retries401OnRefresh('minimax', { refreshOn401: false }), false);
});

test('planAttempts: 可用条目优先；全部冷却时回退到冷却条目；硬跳过只进 hardSkipped', () => {
  const cfg = {
    providers: { a: { apiKey: '1' }, b: { apiKey: '2' }, c: {} },
    routes: {
      r: { chain: [{ provider: 'a' }, { provider: 'b' }, { provider: 'c' }] },
    },
  };
  const noneCooling = planAttempts(cfg, 'r', { cooldownUntil: () => null });
  assert.deepEqual(noneCooling.attempts.map((e) => e.provider), ['a', 'b']);
  assert.deepEqual(noneCooling.hardSkipped, [{ provider: 'c', reason: 'no_apiKey' }]);
  assert.equal(noneCooling.usedFallback, false);

  const allCooling = planAttempts(cfg, 'r', { cooldownUntil: () => Date.now() + 1000 });
  assert.deepEqual(allCooling.attempts.map((e) => e.provider), ['a', 'b']);
  assert.equal(allCooling.usedFallback, true);

  assert.deepEqual(planAttempts(cfg, 'nope', {}), { attempts: [], hardSkipped: [], usedFallback: false });

  // context_limited 是硬跳过（不当兜底），其余条目仍按顺序尝试
  const cfgBig = { providers: { a: { apiKey: '1', maxContextTokens: 1000 }, b: { apiKey: '2' } }, routes: { r: { chain: [{ provider: 'a' }, { provider: 'b' }] } } };
  const pBig = planAttempts(cfgBig, 'r', { estimateTokens: 5000, cooldownUntil: () => null });
  assert.deepEqual(pBig.attempts.map((e) => e.provider), ['b']);
  assert.deepEqual(pBig.hardSkipped, [{ provider: 'a', reason: 'context_limited' }]);
});

test('planAttempts: 兜底槽豁免——链尾配了 truncateOnOverflow 且仅剩它被 context_limited 挡下时，仍尝试链尾', () => {
  const mk = (tailExtra) => ({
    providers: {
      a: { apiKey: '1', maxContextTokens: 1000 },
      tail: { apiKey: '2', maxContextTokens: 1000, ...tailExtra },
    },
    routes: { r: { chain: [{ provider: 'a' }, { provider: 'tail' }] } },
  });
  // 链尾带 truncateOnOverflow：中间槽照旧跳过，链尾放回 attempts 试一次
  const p = planAttempts(mk({ truncateOnOverflow: true }), 'r', { estimateTokens: 5000, cooldownUntil: () => null });
  assert.deepEqual(p.attempts.map((e) => e.provider), ['tail']);
  assert.deepEqual(p.hardSkipped, [{ provider: 'a', reason: 'context_limited' }]);
  assert.equal(p.usedFallback, true);

  // 链尾没配 truncateOnOverflow：照旧全跳过（让 pool.mjs 回 400）
  const p2 = planAttempts(mk({}), 'r', { estimateTokens: 5000, cooldownUntil: () => null });
  assert.deepEqual(p2.attempts, []);
  assert.deepEqual(p2.hardSkipped.map((s) => s.reason), ['context_limited', 'context_limited']);
  assert.equal(p2.usedFallback, false);

  // 链尾带 truncateOnOverflow 但被 context_limited 之外的原因硬跳过（如 no_apiKey）：不豁免
  const cfg3 = {
    providers: { a: { apiKey: '1', maxContextTokens: 1000 } },
    routes: { r: { chain: [{ provider: 'a' }, { provider: 'missing' }] } },
  };
  const p3 = planAttempts(cfg3, 'r', { estimateTokens: 5000, cooldownUntil: () => null });
  assert.deepEqual(p3.attempts, []);
  assert.deepEqual(p3.hardSkipped.map((s) => s.reason), ['context_limited', 'no_provider']);

  // 估算不超限时正常走全部条目，不触发豁免
  const p4 = planAttempts(mk({ truncateOnOverflow: true }), 'r', { estimateTokens: 500, cooldownUntil: () => null });
  assert.deepEqual(p4.attempts.map((e) => e.provider), ['a', 'tail']);
  assert.equal(p4.usedFallback, false);
});

test('planAttempts: 链尾挂未填 key 的占位兜底槽时，truncateOnOverflow 豁免仍对前面的条目生效', () => {
  const cfg = {
    providers: {
      a: { apiKey: '1', maxContextTokens: 1000 },
      doubao: { apiKey: '2', maxContextTokens: 1000, truncateOnOverflow: true },
      apikey_1: { type: 'anthropic', baseUrl: '', apiKey: '', model: '', placeholder: true },
    },
    routes: { r: { chain: [{ provider: 'a' }, { provider: 'doubao' }, { provider: 'apikey_1' }] } },
  };
  const p = planAttempts(cfg, 'r', { estimateTokens: 5000, cooldownUntil: () => null });
  assert.deepEqual(p.attempts.map((e) => e.provider), ['doubao']);
  assert.deepEqual(p.hardSkipped.map((s) => s.reason), ['context_limited', 'no_apiKey']);
  assert.equal(p.usedFallback, true);
});

test('skipReason: 占位兜底槽未填 key → no_apiKey；填了 key 但缺 baseUrl/model → incomplete；填齐后正常可用', () => {
  const base = { now: new Date(2026, 0, 1, 12, 0) };
  const mk = (pv) => ({ providers: { p: pv }, routes: {} });
  assert.equal(skipReason(mk({ type: 'anthropic', baseUrl: '', apiKey: '', model: '', placeholder: true }), { provider: 'p' }, base), 'no_apiKey');
  assert.equal(skipReason(mk({ type: 'anthropic', baseUrl: '', apiKey: 'sk', model: 'm', placeholder: true }), { provider: 'p' }, base), 'incomplete');
  assert.equal(skipReason(mk({ type: 'anthropic', baseUrl: 'https://x', apiKey: 'sk', model: '', placeholder: true }), { provider: 'p' }, base), 'incomplete');
  assert.equal(skipReason(mk({ type: 'anthropic', baseUrl: 'https://x', apiKey: 'sk', model: '', placeholder: true }), { provider: 'p', model: 'm' }, base), null);
  assert.equal(skipReason(mk({ type: 'anthropic', baseUrl: 'https://x', apiKey: 'sk', model: 'm', placeholder: true }), { provider: 'p' }, base), null);
});

test('classifyUpstreamError: 上下文超长透传 400；401/402/403→60s；429→30s；5xx→15s；其它 4xx→15s', () => {
  assert.equal(classifyUpstreamError(400, '{"error":"prompt is too long: xxx"}').action, 'too_long');
  assert.equal(classifyUpstreamError(500, 'ACP -32603 code 613020001').action, 'too_long');
  assert.deepEqual(classifyUpstreamError(401, 'bad key'), { action: 'retry_next', kind: 'auth', cooldownSeconds: 60 });
  assert.equal(classifyUpstreamError(402, '').cooldownSeconds, 60);
  assert.equal(classifyUpstreamError(403, '').cooldownSeconds, 60);
  assert.deepEqual(classifyUpstreamError(429, 'rate limit'), { action: 'retry_next', kind: 'rate', cooldownSeconds: 30 });
  assert.deepEqual(classifyUpstreamError(503, 'boom'), { action: 'retry_next', kind: 'server', cooldownSeconds: 15 });
  assert.deepEqual(classifyUpstreamError(400, 'bad schema'), { action: 'retry_next', kind: 'client', cooldownSeconds: 15 });
});

test('tokens: 英文约 4 字符 1 token，中文约 0.7 token/字；payload 估算为正数', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens('中文四个字符'), Math.round(6 * 0.7));
  const n = estimateRequestTokens({ model: 'm', messages: [{ role: 'user', content: '你好 hello world' }] });
  assert.ok(n > 0 && n < 100);
});

test('Retry-After: 429/5xx 遵守上游 Retry-After（秒数 / HTTP 日期），非法值回落默认，夹到 [1,3600]', () => {
  assert.equal(parseRetryAfter('120'), 120);
  assert.equal(parseRetryAfter('0'), 1);
  assert.equal(parseRetryAfter('99999'), 3600);
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter('garbage'), null);
  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  assert.equal(parseRetryAfter(new Date(now + 45_000).toUTCString(), now), 45);
  assert.equal(classifyUpstreamError(429, 'rate limit', '120').cooldownSeconds, 120);
  assert.equal(classifyUpstreamError(503, 'boom', '7').cooldownSeconds, 7);
  assert.equal(classifyUpstreamError(429, 'rate limit', 'nonsense').cooldownSeconds, 30);
  assert.equal(classifyUpstreamError(401, 'bad key', '120').cooldownSeconds, 60); // 鉴权错误不因 Retry-After 拉长
  assert.equal(classifyUpstreamError(400, 'prompt is too long', '120').action, 'too_long'); // 超长优先
});

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------
test('health: 冷却生效并在到期后自动解除；markOk 清零；snapshot 含计数与最近错误', () => {
  let now = 1_000_000;
  const h = createHealth({ now: () => now });
  assert.equal(h.cooldownUntil('p'), null);
  h.markFail('p', { seconds: 30, kind: 'rate', status: 429, message: 'rate limited' });
  assert.equal(h.cooldownUntil('p'), now + 30_000);
  assert.equal(h.isCooling('p'), true);
  now += 30_000;
  assert.equal(h.cooldownUntil('p'), null); // 到期
  assert.equal(h.isCooling('p'), false);

  h.markFail('p', { seconds: 15, kind: 'server', status: 500, message: 'boom' });
  h.markOk('p', 123.4);
  const snap = h.snapshot().p;
  assert.equal(snap.cooldownUntil, null);
  assert.equal(snap.consecutiveFails, 0);
  assert.equal(snap.ok, 1);
  assert.equal(snap.fail, 2);
  assert.equal(snap.lastLatencyMs, 123);
  assert.equal(snap.lastError.kind, 'server');

  h.reset();
  assert.deepEqual(h.snapshot(), {});
});

test('health.clearCooldown: 只清指定 provider 的冷却与连续失败计数，别的 provider 不动；无状态返回 false', () => {
  let now = 1_000_000;
  const h = createHealth({ now: () => now });
  assert.equal(h.clearCooldown('ghost'), false);
  h.markFail('p1', { seconds: 60, kind: 'rate', status: 429, message: 'x' });
  h.markFail('p2', { seconds: 60, kind: 'rate', status: 429, message: 'y' });
  assert.equal(h.isCooling('p1'), true);
  assert.equal(h.clearCooldown('p1'), true);
  assert.equal(h.isCooling('p1'), false);
  assert.equal(h.snapshot().p1.consecutiveFails, 0);
  assert.equal(h.isCooling('p2'), true); // 互不影响
  assert.equal(h.clearCooldown('p1'), false); // 已经清过了
  // 只计过失败数、冷却已到期：也算清掉了东西
  now += 60_000;
  h.markFail('p3', { seconds: 1, kind: 'server', status: 500, message: 'z' });
  now += 5_000;
  assert.equal(h.clearCooldown('p3'), true);
  assert.equal(h.snapshot().p3.consecutiveFails, 0);
});

test('COOLDOWN_SECONDS 与分类结果一致', () => {
  assert.equal(COOLDOWN_SECONDS.rate, 30);
  assert.equal(COOLDOWN_SECONDS.auth, 60);
  assert.equal(COOLDOWN_SECONDS.network, 30);
});

// ---------------------------------------------------------------------------
// daily-mark
// ---------------------------------------------------------------------------
test('daily-mark: mark 当天有效、跨天失效、clear 后失效', () => {
  const { dir, file } = tmpFile('ginka-mark.json');
  try {
    const mark = createDailyMark(file);
    assert.equal(mark.isMarked(), false);
    mark.mark();
    assert.equal(mark.isMarked(), true);
    assert.equal(mark.isMarked(Date.now() + 24 * 3600 * 1000), false); // 第二天自动失效
    mark.clear();
    assert.equal(mark.isMarked(), false);
    assert.match(beijingDay(Date.UTC(2026, 0, 1, 20, 0)), /^2026-01-02$/); // UTC 20:00 = 北京次日
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// upstream：超时与断开传播
// ---------------------------------------------------------------------------
test('sendUpstream: 上游迟迟不回响应头 → 头超时 abort（不会永久挂起）', async () => {
  const server = http.createServer((req, res) => { /* 故意不响应 */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const t0 = Date.now();
    await assert.rejects(
      () => sendUpstream({ url: `http://127.0.0.1:${port}/v1/messages`, headers: {}, payload: {}, headersTimeoutMs: 150 }),
      /headers timeout/,
    );
    assert.ok(Date.now() - t0 < 3000);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('sendUpstream: clientSignal abort → 上游请求立刻被取消', async () => {
  const server = http.createServer((req, res) => { /* 不响应 */ });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  try {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    await assert.rejects(
      () => sendUpstream({ url: `http://127.0.0.1:${port}/v1/messages`, headers: {}, payload: {}, clientSignal: ac.signal, headersTimeoutMs: 60000 }),
      /client closed/,
    );
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('pipeUpstreamResponse: 透传字节；流空闲超时后主动取消上游并收尾', async () => {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: hi\n\n')); /* 之后不再产出 */ },
  });
  const response = { body: stream };
  const chunks = [];
  const res = {
    destroyed: false, writableEnded: false,
    write(b) { chunks.push(Buffer.from(b)); return true; },
    end() { this.writableEnded = true; },
    once() {},
  };
  const ac = new AbortController();
  const t0 = Date.now();
  await pipeUpstreamResponse(response, res, { controller: ac, idleTimeoutMs: 120 });
  assert.equal(Buffer.concat(chunks).toString(), 'data: hi\n\n');
  assert.equal(res.writableEnded, true);
  assert.equal(ac.signal.aborted, true);
  assert.ok(Date.now() - t0 < 2000);
});

test('http-util: 鉴权只认配置里的 poolApiKey；配置缺失一律拒绝', () => {
  const mk = (h) => ({ headers: h });
  assert.equal(requestKey(mk({ 'x-api-key': 'pool-local-key' })), 'pool-local-key');
  assert.equal(requestKey(mk({ authorization: 'Bearer abc' })), 'abc');
  const cfg = { poolApiKey: 'secret' };
  assert.equal(authorized(cfg, mk({ 'x-api-key': 'secret' })), true);
  assert.equal(authorized(cfg, mk({ authorization: 'Bearer secret' })), true);
  assert.equal(authorized(cfg, mk({ 'x-api-key': 'pool-local-key' })), false); // 写死后门已移除
  assert.equal(authorized(cfg, mk({ 'x-api-key': 'nope' })), false);
  assert.equal(authorized({}, mk({ 'x-api-key': 'pool-local-key' })), false); // 没配 key → 全拒
  assert.equal(authorized({ poolApiKey: '' }, mk({})), false);
});

test('logger: 异步批量写入；超过 maxBytes 自动轮转并保留历史文件', async () => {
  const { dir, file } = tmpFile('test.log');
  try {
    const log = createLogger(file, { maxBytes: 200, keep: 2 });
    const line = (c) => c.repeat(60);
    log.write(line('a'));
    log.write(line('b'));
    await log.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), line('a') + '\n' + line('b') + '\n');
    assert.equal(fs.existsSync(file + '.1'), false);

    log.write(line('c')); await log.flush(); // 累计 183 字节，未超限
    assert.equal(fs.existsSync(file + '.1'), false);
    log.write(line('d')); await log.flush(); // 183+61 > 200 → 轮转：a/b/c 进 .1，d 写新文件
    assert.equal(fs.existsSync(file + '.1'), true);
    assert.equal(fs.readFileSync(file, 'utf8'), line('d') + '\n');
    assert.ok(fs.readFileSync(file + '.1', 'utf8').includes(line('a')));
    assert.ok(fs.readFileSync(file + '.1', 'utf8').includes(line('c')));

    log.write(line('e')); await log.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), line('d') + '\n' + line('e') + '\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('logger: 空队列 flush 后不会卡死，后续写入仍会落盘', async () => {
  const { dir, file } = tmpFile('empty-flush.log');
  try {
    const log = createLogger(file, { maxBytes: 4096, keep: 1 });
    await log.flush(); // 队列为空时 flush：drain 同步结束，不能把已完成的 Promise 留在 flushing 上
    await log.flush();
    log.write('after-empty-flush');
    await log.flush();
    assert.equal(fs.readFileSync(file, 'utf8'), 'after-empty-flush\n');
    // 只靠定时器（不手动 flush）也要能落盘
    log.write('timer-path');
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(fs.readFileSync(file, 'utf8'), 'after-empty-flush\ntimer-path\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('isExhaustedError: 并发限流不算耗尽，真正的额度用尽才算', () => {
  assert.equal(isExhaustedError('{"error":{"message":"The free group GINKA自营-free allows 3 concurrent request(s) per user. Wait for your other requests to finish"}}'), false);
  assert.equal(isExhaustedError('当前并发请求过多，请稍后再试'), false);
  assert.equal(isExhaustedError('{"error":{"message":"今日免费额度已用完"}}'), true);
  assert.equal(isExhaustedError('quota exhausted'), true);
  assert.equal(isExhaustedError(''), false);
});

test('maskKey: 空返回空；长 key 前后 4 位；短 key 只露 2 位', () => {
  assert.equal(maskKey(''), '');
  assert.equal(maskKey(null), '');
  assert.equal(maskKey('sk-444e695b944942b39f03ce40dee62a20'), 'sk-4····2a20');
  assert.equal(maskKey('abcd'), 'ab····');
});

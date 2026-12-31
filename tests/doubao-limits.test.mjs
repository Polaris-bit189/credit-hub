import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LIMITS, normalizeLimits, createSlotLimiter } from '../doubao-proxy/limits.mjs';

test('limits: normalizeLimits 默认值与夹取', () => {
  assert.deepEqual(normalizeLimits(undefined), { ...DEFAULT_LIMITS });
  const n = normalizeLimits({ perSlotConcurrency: -5, queueTimeoutMs: 99999999, largeRequestBytes: 0, largeRequestBudget: -1, largeRequestWindowMs: 10 });
  assert.equal(n.perSlotConcurrency, 0);
  assert.equal(n.queueTimeoutMs, 3600000);
  assert.equal(n.largeRequestBytes, 0);
  assert.equal(n.largeRequestBudget, 0);
  assert.equal(n.largeRequestWindowMs, 1000);
});

test('limits: 每账号并发排队与释放移交', async () => {
  const limiter = createSlotLimiter({ config: { perSlotConcurrency: 1, queueTimeoutMs: 2000 } });
  const a = await limiter.acquire('slot-1');
  assert.equal(a.ok, true);
  let bResolved = false;
  const bPromise = limiter.acquire('slot-1').then((r) => { bResolved = true; return r; });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(bResolved, false);
  assert.equal(limiter.stats().active['slot-1'], 1);
  assert.equal(limiter.stats().queued['slot-1'], 1);
  a.release();
  const b = await bPromise;
  assert.equal(b.ok, true);
  assert.equal(bResolved, true);
  assert.equal(limiter.stats().queued['slot-1'], undefined);
  b.release();
  assert.deepEqual(limiter.stats().active, {});
  // 重复 release 不破坏计数
  const c = await limiter.acquire('slot-1');
  assert.equal(c.ok, true);
  c.release(); c.release();
  assert.deepEqual(limiter.stats().active, {});
});

test('limits: 排队超时返回 queue_timeout；不限制并发时恒成功', async () => {
  const limiter = createSlotLimiter({ config: { perSlotConcurrency: 1, queueTimeoutMs: 30 } });
  const a = await limiter.acquire('slot-1');
  const b = await limiter.acquire('slot-1');
  assert.deepEqual(b, { ok: false, reason: 'queue_timeout' });
  a.release();
  const unlimited = createSlotLimiter({ config: { perSlotConcurrency: 0 } });
  const r1 = await unlimited.acquire('slot-1');
  const r2 = await unlimited.acquire('slot-1');
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  r1.release(); r2.release();
});

test('limits: 大请求滑窗预算按账号独立、窗口过期恢复', async () => {
  let t = 100000;
  const limiter = createSlotLimiter({
    config: { perSlotConcurrency: 0, largeRequestBytes: 100, largeRequestBudget: 2, largeRequestWindowMs: 1000 },
    now: () => t,
  });
  assert.equal(limiter.isLarge(99), false);
  assert.equal(limiter.isLarge(100), true);
  const l1 = await limiter.acquire('slot-1', { large: true });
  const l2 = await limiter.acquire('slot-1', { large: true });
  assert.equal(l1.ok, true);
  assert.equal(l2.ok, true);
  assert.deepEqual(await limiter.acquire('slot-1', { large: true }), { ok: false, reason: 'large_budget' });
  // 小请求不受影响；其它账号独立
  const small = await limiter.acquire('slot-1', { large: false });
  assert.equal(small.ok, true);
  const other = await limiter.acquire('slot-2', { large: true });
  assert.equal(other.ok, true);
  // 窗口滑过后恢复
  t += 1001;
  const l3 = await limiter.acquire('slot-1', { large: true });
  assert.equal(l3.ok, true);
  l1.release(); l2.release(); small.release(); other.release(); l3.release();
});

test('limits: release({ refundLarge: true }) 退回本地失败未发往上游的大请求配额', async () => {
  let t = 200000;
  const limiter = createSlotLimiter({
    config: { perSlotConcurrency: 2, largeRequestBytes: 100, largeRequestBudget: 1, largeRequestWindowMs: 60000 },
    now: () => t,
  });
  const l1 = await limiter.acquire('slot-1', { large: true });
  assert.equal(l1.ok, true);
  assert.equal(limiter.stats().large['slot-1'], 1);
  // 退回配额后，同一时间窗口内仍可再次申请
  l1.release({ refundLarge: true });
  assert.equal(limiter.stats().large['slot-1'], undefined);
  const l2 = await limiter.acquire('slot-1', { large: true });
  assert.equal(l2.ok, true);
  // 正常释放不退回，预算被占满
  l2.release();
  assert.deepEqual(await limiter.acquire('slot-1', { large: true }), { ok: false, reason: 'large_budget' });
  // 重复 release({ refundLarge: true }) 无效
  l2.release({ refundLarge: true });
  assert.equal(limiter.stats().large['slot-1'], 1);
});

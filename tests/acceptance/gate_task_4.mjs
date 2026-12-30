// Gate-Cmd: node --test tests/acceptance/gate_task_4.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LIMITS, normalizeLimits, createSlotLimiter } from '../../doubao-proxy/limits.mjs';

const DEFAULT_OBJ = {
  perSlotConcurrency: 2,
  queueTimeoutMs: 120000,
  largeRequestBytes: 131072,
  largeRequestBudget: 6,
  largeRequestWindowMs: 120000,
};

function withTimeout(promise, ms, label = 'timeout') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(label)), ms);
    timer.unref?.();
    promise.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); },
    );
  });
}

test('DEFAULT_LIMITS is frozen with spec defaults; normalizeLimits fills missing/invalid with defaults', () => {
  assert.deepEqual({ ...DEFAULT_LIMITS }, DEFAULT_OBJ);
  assert.equal(Object.isFrozen(DEFAULT_LIMITS), true);
  assert.deepEqual(normalizeLimits(undefined), DEFAULT_OBJ);
  assert.deepEqual(normalizeLimits(null), DEFAULT_OBJ);
  assert.deepEqual(normalizeLimits({}), DEFAULT_OBJ);
  assert.deepEqual(normalizeLimits({
    perSlotConcurrency: 'oops',
    queueTimeoutMs: 'oops',
    largeRequestBytes: 'oops',
    largeRequestBudget: 'oops',
    largeRequestWindowMs: 'oops',
  }), DEFAULT_OBJ);
  assert.deepEqual(normalizeLimits({ perSlotConcurrency: 3 }), { ...DEFAULT_OBJ, perSlotConcurrency: 3 });
});

test('normalizeLimits accepts documented boundary values', () => {
  const low = { perSlotConcurrency: 0, queueTimeoutMs: 0, largeRequestBytes: 0, largeRequestBudget: 0, largeRequestWindowMs: 1000 };
  assert.deepEqual(normalizeLimits(low), low);
  const high = { perSlotConcurrency: 64, queueTimeoutMs: 3600000, largeRequestBytes: 67108864, largeRequestBudget: 1000, largeRequestWindowMs: 86400000 };
  assert.deepEqual(normalizeLimits(high), high);
});

test('isLarge uses threshold >= and disables when largeRequestBytes is 0', () => {
  const lim = createSlotLimiter({ config: { largeRequestBytes: 100 } });
  assert.equal(lim.isLarge(0), false);
  assert.equal(lim.isLarge(99), false);
  assert.equal(lim.isLarge(100), true);
  assert.equal(lim.isLarge(101), true);

  const def = createSlotLimiter({});
  assert.equal(def.isLarge(131071), false);
  assert.equal(def.isLarge(131072), true);

  const disabled = createSlotLimiter({ config: { largeRequestBytes: 0 } });
  assert.equal(disabled.isLarge(0), false);
  assert.equal(disabled.isLarge(1e9), false);
});

test('per-slot concurrency with queueTimeoutMs=0 rejects immediately, releases cleanly, and isolates keys', async () => {
  const lim = createSlotLimiter({ config: { perSlotConcurrency: 1, queueTimeoutMs: 0, largeRequestBytes: 0 } });
  const a = await lim.acquire('slot-1', { large: false });
  assert.equal(a.ok, true);
  assert.equal(typeof a.release, 'function');
  let stats = lim.stats();
  assert.equal(stats.active['slot-1'], 1);
  assert.equal(typeof stats.queued, 'object');
  assert.equal(typeof stats.large, 'object');
  assert.equal(stats.config.perSlotConcurrency, 1);

  const b = await lim.acquire('slot-1', { large: false });
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'queue_timeout');
  assert.equal(lim.stats().active['slot-1'], 1);

  const other = await lim.acquire('slot-2', { large: false });
  assert.equal(other.ok, true);
  other.release();

  a.release();
  stats = lim.stats();
  assert.equal(stats.active['slot-1'] || 0, 0);

  const c = await lim.acquire('slot-1', { large: false });
  assert.equal(c.ok, true);
  c.release();
  assert.equal(lim.stats().active['slot-1'] || 0, 0);
});

test('waiting acquire resolves after release and keeps active count at one', async () => {
  const lim = createSlotLimiter({ config: { perSlotConcurrency: 1, queueTimeoutMs: 1000, largeRequestBytes: 0 } });
  const hold = await lim.acquire('slot-1', { large: false });
  const pending = lim.acquire('slot-1', { large: false });
  await new Promise((r) => setTimeout(r, 10));
  let stats = lim.stats();
  assert.equal(stats.queued['slot-1'], 1);
  assert.equal(stats.active['slot-1'], 1);

  hold.release();
  const next = await withTimeout(pending, 1000, 'queued acquire did not resolve');
  assert.equal(next.ok, true);
  assert.equal(typeof next.release, 'function');
  stats = lim.stats();
  assert.equal(stats.active['slot-1'], 1);
  assert.equal(stats.queued['slot-1'] || 0, 0);

  next.release();
  assert.equal(lim.stats().active['slot-1'] || 0, 0);
});

test('queued acquire times out with reason queue_timeout and leaves no stuck state', async () => {
  const lim = createSlotLimiter({ config: { perSlotConcurrency: 1, queueTimeoutMs: 40, largeRequestBytes: 0 } });
  const hold = await lim.acquire('slot-1', { large: false });
  const waiting = lim.acquire('slot-1', { large: false });
  const result = await withTimeout(waiting, 1500, 'queue timeout did not settle');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'queue_timeout');
  const stats = lim.stats();
  assert.equal(stats.active['slot-1'], 1);
  assert.equal(stats.queued['slot-1'] || 0, 0);
  hold.release();
  assert.equal(lim.stats().active['slot-1'] || 0, 0);
});

test('large request budget is per-key sliding window; non-large requests are unaffected', async () => {
  let clock = 1_000_000;
  const lim = createSlotLimiter({
    config: { perSlotConcurrency: 4, queueTimeoutMs: 0, largeRequestBytes: 100, largeRequestBudget: 2, largeRequestWindowMs: 1000 },
    now: () => clock,
  });

  const l1 = await lim.acquire('slot-1', { large: true });
  assert.equal(l1.ok, true);
  l1.release();
  const l2 = await lim.acquire('slot-1', { large: true });
  assert.equal(l2.ok, true);
  l2.release();

  const l3 = await lim.acquire('slot-1', { large: true });
  assert.equal(l3.ok, false);
  assert.equal(l3.reason, 'large_budget');

  const small = await lim.acquire('slot-1', { large: false });
  assert.equal(small.ok, true);
  small.release();

  const otherKey = await lim.acquire('slot-2', { large: true });
  assert.equal(otherKey.ok, true);
  otherKey.release();

  clock += 1001;
  const l4 = await lim.acquire('slot-1', { large: true });
  assert.equal(l4.ok, true);
  l4.release();
});

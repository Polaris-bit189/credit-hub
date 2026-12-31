/**
 * 豆包账号槽限额：每槽并发上限（满员排队，超时跳过该槽）+ 大请求滑动窗口预算。
 *
 * 语义对齐 DoubaoWork2API 的 routing/并发控制：大请求按 JSON 字节数判定，在窗口内
 * 超过预算后该槽直接跳过（不排队，避免大请求在队列里白白等待）。
 * 所有时间依赖均可注入（now / setTimer / clearTimer）以便测试。
 */
export const DEFAULT_LIMITS = Object.freeze({
  perSlotConcurrency: 2,
  queueTimeoutMs: 120000,
  largeRequestBytes: 131072,
  largeRequestBudget: 6,
  largeRequestWindowMs: 120000,
});

function intOr(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

export function normalizeLimits(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    perSlotConcurrency: intOr(src.perSlotConcurrency, DEFAULT_LIMITS.perSlotConcurrency, { max: 64 }),
    queueTimeoutMs: intOr(src.queueTimeoutMs, DEFAULT_LIMITS.queueTimeoutMs, { max: 3600000 }),
    largeRequestBytes: intOr(src.largeRequestBytes, DEFAULT_LIMITS.largeRequestBytes, { max: 64 * 1024 * 1024 }),
    largeRequestBudget: intOr(src.largeRequestBudget, DEFAULT_LIMITS.largeRequestBudget, { max: 1000 }),
    largeRequestWindowMs: intOr(src.largeRequestWindowMs, DEFAULT_LIMITS.largeRequestWindowMs, { min: 1000, max: 86400000 }),
  };
}

export function createSlotLimiter({ config, now = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const cfg = normalizeLimits(config);
  const active = new Map(); // key -> 在途计数
  const queues = new Map(); // key -> [{ settled, resolve, timer, large }]
  const largeWindows = new Map(); // key -> 时间戳数组

  function isLarge(bytes) {
    return cfg.largeRequestBytes > 0 && Number(bytes) >= cfg.largeRequestBytes;
  }

  function pruneWindow(key) {
    const list = largeWindows.get(key);
    if (!list) return [];
    const cutoff = now() - cfg.largeRequestWindowMs;
    const kept = list.filter((t) => t > cutoff);
    if (kept.length) largeWindows.set(key, kept);
    else largeWindows.delete(key);
    return kept;
  }

  function largeBlocked(key) {
    if (!(cfg.largeRequestBudget > 0)) return false;
    return pruneWindow(key).length >= cfg.largeRequestBudget;
  }

  function admitLarge(key) {
    const ts = now();
    const list = largeWindows.get(key) || [];
    list.push(ts);
    largeWindows.set(key, list);
    return ts;
  }

  function refundLarge(key, ts) {
    if (ts === null || ts === undefined) return;
    const list = largeWindows.get(key);
    if (!list) return;
    const idx = list.lastIndexOf(ts);
    if (idx < 0) return;
    list.splice(idx, 1);
    if (!list.length) largeWindows.delete(key);
  }

  function makeRelease(key, largeTs = null, { trackActive = true } = {}) {
    let released = false;
    return ({ refundLarge: shouldRefund = false } = {}) => {
      if (released) return;
      released = true;
      if (shouldRefund) refundLarge(key, largeTs);
      if (!trackActive) return;
      const queue = queues.get(key);
      const next = queue?.shift();
      if (next) {
        if (!queue.length) queues.delete(key);
        if (next.timer) clearTimer(next.timer);
        if (!next.settled) {
          next.settled = true;
          const nextLargeTs = next.large ? admitLarge(key) : null;
          next.resolve({ ok: true, release: makeRelease(key, nextLargeTs) });
        }
        return;
      }
      const left = (active.get(key) || 1) - 1;
      if (left <= 0) active.delete(key);
      else active.set(key, left);
    };
  }

  /**
   * 申请某账号槽的一个并发名额。
   * @returns {Promise<{ok:true, release:Function} | {ok:false, reason:'large_budget'|'queue_timeout'}>}
   */
  function acquire(key, { large = false } = {}) {
    if (large && largeBlocked(key)) return Promise.resolve({ ok: false, reason: 'large_budget' });
    if (cfg.perSlotConcurrency <= 0) {
      const largeTs = large ? admitLarge(key) : null;
      return Promise.resolve({ ok: true, release: makeRelease(key, largeTs, { trackActive: false }) });
    }
    const inUse = active.get(key) || 0;
    if (inUse < cfg.perSlotConcurrency) {
      active.set(key, inUse + 1);
      const largeTs = large ? admitLarge(key) : null;
      return Promise.resolve({ ok: true, release: makeRelease(key, largeTs) });
    }
    // 超出 brief 原码：queueTimeoutMs=0 表示不排队，立即返回 queue_timeout
    if (cfg.queueTimeoutMs <= 0) return Promise.resolve({ ok: false, reason: 'queue_timeout' });
    return new Promise((resolve) => {
      const entry = { settled: false, resolve, timer: null, large };
      entry.timer = setTimer(() => {
        if (entry.settled) return;
        entry.settled = true;
        const queue = queues.get(key) || [];
        const idx = queue.indexOf(entry);
        if (idx >= 0) queue.splice(idx, 1);
        if (!queue.length) queues.delete(key);
        resolve({ ok: false, reason: 'queue_timeout' });
      }, cfg.queueTimeoutMs);
      // 超出 brief 原码：不 unref，否则无其他 handle 时事件循环提前结束会把等待中的 acquire 取消
      const queue = queues.get(key) || [];
      queue.push(entry);
      queues.set(key, queue);
    });
  }

  function stats() {
    return {
      config: cfg,
      active: Object.fromEntries(active),
      queued: Object.fromEntries([...queues.entries()].map(([k, q]) => [k, q.length])),
      large: Object.fromEntries([...largeWindows.keys()].map((k) => [k, pruneWindow(k).length])),
    };
  }

  return { acquire, isLarge, stats };
}

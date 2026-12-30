/**
 * 上游「上下文上限」学习表（进程内，带 TTL）。
 *
 * 上游窗口不一致：WorkBuddy deepseek-v4.1-flash 有时 100k 有时 1M；豆包 ACP 只给 613020001 不给数字。
 * 某 provider 报「上下文超长」后记下它的上限（有数字用数字，没有就用当时的估算值），
 * 之后估算超过上限的请求直接跳过它，省一轮注定失败的往返。TTL 到期自动失效（上限可能会变）。
 *
 * 只收紧不放松：上游报超长时不带具体数字（如豆包 613020001），只能拿失败请求的估算值当上限；
 * 这个估算值是「上界」而不是真上限（混合代码密度下 26 万字符的请求估出来才 7.5 万 token）。
 * 若后来的失败请求估算更大（比如 51 万），不能拿它覆盖掉已经学到的小值，否则上限被高估数倍。
 */
export function createContextLimits({ ttlMs = 5 * 60 * 1000, now = () => Date.now() } = {}) {
  const map = new Map(); // provider -> { limit, at }
  function observe(provider, limit, estimate) {
    if (!provider) return;
    const n = Number(limit);
    const e = Number(estimate);
    const lim = Number.isFinite(n) && n >= 1000 ? Math.floor(n)
      : Number.isFinite(e) && e > 0 ? Math.floor(e) : null;
    if (lim == null) return;
    const prev = map.get(provider);
    const prevAlive = prev !== undefined && now() - prev.at <= ttlMs;
    const next = prevAlive ? Math.min(prev.limit, lim) : lim;
    map.set(provider, { limit: next, at: now() });
  }
  function limitOf(provider) {
    const hit = map.get(provider);
    if (!hit) return null;
    if (now() - hit.at > ttlMs) { map.delete(provider); return null; }
    return hit.limit;
  }
  function reset() { map.clear(); }
  function snapshot() {
    const out = {};
    for (const [k, v] of map) {
      if (now() - v.at <= ttlMs) out[k] = { limit: v.limit, ageMs: now() - v.at };
    }
    return out;
  }
  return { observe, limitOf, reset, snapshot };
}
/**
 * Provider 运行时健康状态：冷却（cooldown）+ 请求计数 + 最近错误 + 最近延迟。
 * 纯内存；进程重启即清空（持久化的只有 daily-mark 这类“当日耗尽”标记）。
 */

export const COOLDOWN_SECONDS = { auth: 60, rate: 30, server: 15, network: 30, client: 15 };

export function createHealth({ now = () => Date.now() } = {}) {
  /** @type {Map<string, any>} */
  const byProvider = new Map();

  function state(provider) {
    let s = byProvider.get(provider);
    if (!s) {
      s = {
        cooldownUntil: 0,
        consecutiveFails: 0,
        accounts: new Map(), // account -> { cooldownUntil, consecutiveFails }
        ok: 0,
        fail: 0,
        lastOkAt: null,
        lastError: null, // { kind, status, message, at }
        lastLatencyMs: null,
      };
      byProvider.set(provider, s);
    }
    return s;
  }

  function accountState(provider, account) {
    const s = state(provider);
    let a = s.accounts.get(account);
    if (!a) { a = { cooldownUntil: 0, consecutiveFails: 0 }; s.accounts.set(account, a); }
    return a;
  }

  return {
    /** 仍在冷却中则返回截止时间戳，否则 null */
    cooldownUntil(provider) {
      const s = byProvider.get(provider);
      if (!s || !(s.cooldownUntil > now())) return null;
      return s.cooldownUntil;
    },

    isCooling(provider) {
      return this.cooldownUntil(provider) !== null;
    },

    /** 账号级冷却：仍在冷却中返回截止时间戳，否则 null */
    accountCooldownUntil(provider, account) {
      if (!account) return null;
      const s = byProvider.get(provider);
      const a = s && s.accounts.get(account);
      if (!a || !(a.cooldownUntil > now())) return null;
      return a.cooldownUntil;
    },

    /**
     * 记一次失败。
     * - 带 account：账号级冷却（provider 级不受影响）；退避指数增长 base*2^(n-1)，封顶 300s。
     * - 不带 account：provider 级冷却，按传入 seconds（默认 15）。
     * @returns {{cooldownSeconds: number}}
     */
    markFail(provider, { seconds = 15, kind = 'error', message = '', status = null, account = null } = {}) {
      const s = state(provider);
      const t = now();
      s.fail += 1;
      s.lastError = { kind, status, message: String(message || '').slice(0, 300), at: new Date(t).toISOString() };
      if (account) {
        const a = accountState(provider, account);
        a.consecutiveFails += 1;
        const base = Math.max(0, Number(seconds) || 0);
        const capped = Math.min(300, base * Math.pow(2, a.consecutiveFails - 1));
        a.cooldownUntil = t + capped * 1000;
        return { cooldownSeconds: capped };
      }
      s.cooldownUntil = t + Math.max(0, Number(seconds) || 0) * 1000;
      s.consecutiveFails += 1;
      return { cooldownSeconds: Math.max(0, Number(seconds) || 0) };
    },

    /** 账号级失败（不改 provider 级健康计数）：指数退避 base*2^(n-1)，封顶 300s。返回实际冷却秒数。 */
    markAccountFail(provider, account, { seconds = 15 } = {}) {
      if (!account) return { cooldownSeconds: 0 };
      const a = accountState(provider, account);
      const t = now();
      a.consecutiveFails += 1;
      const base = Math.max(0, Number(seconds) || 0);
      const capped = Math.min(300, base * Math.pow(2, a.consecutiveFails - 1));
      a.cooldownUntil = t + capped * 1000;
      return { cooldownSeconds: capped };
    },

    markOk(provider, latencyMs, account = null) {
      const s = state(provider);
      s.ok += 1;
      s.lastOkAt = new Date(now()).toISOString();
      if (Number.isFinite(latencyMs)) s.lastLatencyMs = Math.round(latencyMs);
      if (account) {
        const a = accountState(provider, account);
        a.cooldownUntil = 0;
        a.consecutiveFails = 0;
        return;
      }
      s.cooldownUntil = 0;
      s.consecutiveFails = 0;
    },

    /** 清掉某个 provider 下全部账号级冷却（自修用：账号全冷却时探活无法通过，只能显式放行） */
    clearAccountCooldowns(provider) {
      const s = byProvider.get(provider);
      if (!s) return 0;
      let n = 0;
      for (const a of s.accounts.values()) {
        if (a.cooldownUntil > now() || a.consecutiveFails > 0) n++;
        a.cooldownUntil = 0;
        a.consecutiveFails = 0;
      }
      return n;
    },

    /** 只清单个 provider 的冷却与连续失败计数（自修用：探活已证明正常但仍在冷却中）；返回是否清掉了东西 */
    clearCooldown(provider) {
      const s = byProvider.get(provider);
      if (!s) return false;
      const had = s.cooldownUntil > now() || s.consecutiveFails > 0;
      s.cooldownUntil = 0;
      s.consecutiveFails = 0;
      return had;
    },

    reset() {
      byProvider.clear();
    },

    /** 给 /admin/status / /admin/metrics 用的只读快照 */
    snapshot() {
      const out = {};
      for (const [provider, s] of byProvider) {
        out[provider] = {
          cooldownUntil: s.cooldownUntil > now() ? s.cooldownUntil : null,
          consecutiveFails: s.consecutiveFails,
          ok: s.ok,
          fail: s.fail,
          lastOkAt: s.lastOkAt,
          lastError: s.lastError,
          lastLatencyMs: s.lastLatencyMs,
          accountCooldowns: Object.fromEntries([...s.accounts].filter(([, a]) => a.cooldownUntil > now()).map(([k, a]) => [k, a.cooldownUntil])),
        };
      }
      return out;
    },
  };
}
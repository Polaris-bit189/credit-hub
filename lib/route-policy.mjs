/**
 * 路由策略：给定一条链的候选条目，按策略决定尝试顺序。
 *
 * 这是纯函数层（无 I/O），由 failover.planAttempts 在「跳过判定之后」调用，
 * 对已通过 skip 的条目重排；策略只改顺序、不改变「哪些条目可试」。
 *
 * 策略（routes.<name>.strategy）：
 *   - ordered（默认，不传即此）：保持 chain 原序，行为与旧版完全一致；
 *   - free-first：免费/额度类（provider.tier === 'free' 或免费窗口时段）排前面，付费兜底排后面；
 *   - cheapest：按 provider.costRank 升序（没配的按 100 排后面）；
 *   - smart：按「剩余额度」升序（快用完的先签/先用，与 checkin.py 的队列一致），
 *            没有余额信息的条目保持原序排在后面。
 *   - round-robin：按请求序号轮转起点（ctx.rr 由调用方递增）。
 *
 * 策略非法/抛错一律 fail-open 回原序（绝不因为策略配置写错让请求失败）。
 */

/** 归一化策略名；未知值回落 ordered */
export function normalizeStrategy(s) {
  const v = String(s || '').trim().toLowerCase();
  if (!v) return 'ordered';
  if (['ordered', 'free-first', 'freefirst', 'cheapest', 'smart', 'round-robin', 'roundrobin', 'rr'].includes(v)) {
    if (v === 'freefirst') return 'free-first';
    if (v === 'roundrobin' || v === 'rr') return 'round-robin';
    return v;
  }
  return 'ordered';
}

/** 该 provider 是否「免费/额度类」（free-first 策略用） */
function isFreeTier(pv) {
  if (!pv || typeof pv !== 'object') return false;
  if (pv.tier === 'free' || pv.tier === 'quota') return true;
  if (pv.placeholder) return false; // 付费兜底槽
  // 带账号池（每日积分/签到）的 provider 视为免费额度类
  if (pv.accountsKind) return true;
  return false;
}

/** 该 provider 的「剩余额度」：ctx.balance(provider) 或 provider.balance 或 null */
function balanceOf(pv, ctx) {
  try {
    if (ctx && typeof ctx.balance === 'function') {
      const b = ctx.balance(pv?.__name || pv?.name || '');
      if (b != null && Number.isFinite(Number(b))) return Number(b);
    }
  } catch {}
  if (pv && pv.balance != null && Number.isFinite(Number(pv.balance))) return Number(pv.balance);
  return null;
}

/**
 * @param {object[]} entries 已通过 skip 的链条目（planAttempts 的 attempts）
 * @param {object} cfg
 * @param {{strategy?: string, ctx?: object}} opts
 * @returns {object[]} 重排后的新数组（不修改入参）
 */
export function applyRouteStrategy(entries, cfg, { strategy = 'ordered', ctx = {} } = {}) {
  const list = Array.isArray(entries) ? entries.slice() : [];
  const name = normalizeStrategy(strategy);
  try {
    if (name === 'ordered') return list;
    const prov = (e) => (cfg?.providers?.[e.provider] || {});
    const withIndex = list.map((e, i) => ({ e, i }));

    if (name === 'free-first') {
      withIndex.sort((a, b) => {
        const fa = isFreeTier(prov(a.e)) ? 0 : 1;
        const fb = isFreeTier(prov(b.e)) ? 0 : 1;
        return fa !== fb ? fa - fb : a.i - b.i;
      });
      return withIndex.map((x) => x.e);
    }

    if (name === 'cheapest') {
      const rank = (e) => {
        const p = prov(e);
        const r = Number(p.costRank);
        return Number.isFinite(r) ? r : 100;
      };
      withIndex.sort((a, b) => {
        const ra = rank(a.e), rb = rank(b.e);
        return ra !== rb ? ra - rb : a.i - b.i;
      });
      return withIndex.map((x) => x.e);
    }

    if (name === 'smart') {
      // 剩余额度升序（快用完先用），无余额信息的排最后（保持原序）
      const bal = (e) => {
        const p = prov(e);
        const b = balanceOf({ ...p, __name: e.provider }, ctx);
        return b == null ? Infinity : b;
      };
      withIndex.sort((a, b) => {
        const ba = bal(a.e), bb = bal(b.e);
        if (ba === bb) return a.i - b.i;
        return ba - bb;
      });
      return withIndex.map((x) => x.e);
    }

    if (name === 'round-robin') {
      const n = list.length;
      if (n <= 1) return list;
      const rr = Number.isFinite(Number(ctx?.rr)) ? Math.abs(Math.trunc(Number(ctx.rr))) : 0;
      const start = rr % n;
      return list.slice(start).concat(list.slice(0, start));
    }
  } catch {
    return list; // fail-open
  }
  return list;
}

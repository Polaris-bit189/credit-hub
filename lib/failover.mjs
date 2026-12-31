/**
 * 链路规划与错误分类（纯函数，无 I/O，便于单测）。
 *
 * - inWindow: 时间窗口判断（支持跨零点）
 * - skipReason: 单个链路条目当前能否使用
 * - planAttempts: 给定 route → 本次要依次尝试的条目
 * - classifyUpstreamError: 上游非 2xx 响应 → 动作（上下文超长换下一个 provider 试；都装不下再回 400）
 */

import { TOO_LONG_RE, isTooLong, parseContextLimit } from './upstream-errors.mjs';
import { applyRouteStrategy } from './route-policy.mjs';

/** 上下文超长文案识别统一在 lib/upstream-errors.mjs（原样 re-export，保持本模块的旧导出名） */
export { TOO_LONG_RE };

/** "HH:MM" 格式的当前本地时间是否在 [start, end) 内；跨零点（start > end）也支持 */
export function inWindow(windowArr, now = new Date()) {
  if (!Array.isArray(windowArr) || windowArr.length !== 2) return true;
  const [s, e] = windowArr;
  const mins = now.getHours() * 60 + now.getMinutes();
  const parse = (t) => { const [h, m] = String(t).split(':').map(Number); return (h || 0) * 60 + (m || 0); };
  const sm = parse(s), em = parse(e);
  return sm <= em ? (mins >= sm && mins < em) : (mins >= sm || mins < em);
}

/** 某些 provider 的 429 代表“当日全站免费额度用完”，需要整天跳过（默认为 ginka_free） */
export function isExhaustible(providerName, pv) {
  if (pv && pv.exhaustOn429 === false) return false;
  return providerName === 'ginka_free' || (pv && pv.exhaustOn429 === true);
}

/**
 * 某些 provider 的 401 只是 access token 刚过期（带 refreshToken 的账号池）：强制刷新一次原地重试同一个号。
 * 不再按 provider 名写死——默认 only 带 refreshToken 的账号池类 provider 才走，可用 refreshOn401 显式覆盖。
 */
export function retries401OnRefresh(providerName, pv) {
  if (pv && typeof pv.refreshOn401 === 'boolean') return pv.refreshOn401;
  return providerName === 'minimax' || !!(pv && pv.accountsKind === 'minimax');
}

/**
 * 该条目当前不可用的原因；可用返回 null。
 * ctx: { now?: Date, cooldownUntil?: (provider) => number|null, isExhausted?: (provider, pv) => boolean,
 *        estimateTokens?: number（本次请求的估算 token 数）,
 *        contextLimit?: (provider) => number|null（学到的/运行时上下文上限） }
 */
export function skipReason(cfg, entry, ctx = {}) {
  const pv = cfg.providers?.[entry.provider];
  if (!pv) return 'no_provider';
  // 配了账号文件（accountsKind）的 provider 凭据来自账号池，不要求 apiKey
  if (!pv.apiKey && !pv.accountsKind) return 'no_apiKey';
  // 占位兜底槽（placeholder）：填了 key 但还没填齐 baseUrl / model 时也跳过，避免拿空 URL 去打上游
  if (pv.placeholder && pv.apiKey && (!pv.baseUrl || !(entry.model || pv.model))) return 'incomplete';
  if (entry.window && !inWindow(entry.window, ctx.now)) return 'outside_window';
  if (ctx.isExhausted && isExhaustible(entry.provider, pv) && ctx.isExhausted(entry.provider, pv)) return 'exhausted';
  if (ctx.cooldownUntil && ctx.cooldownUntil(entry.provider) != null) return 'cooldown';
  // 上下文容量预判：取「静态配置 maxContextTokens（entry 或 provider）」与「运行时学到的上限」中更小的那个
  const tokens = ctx.estimateTokens ?? ctx.estimatedTokens;
  if (Number.isFinite(tokens) && tokens > 0) {
    let lim = entry.maxContextTokens ?? pv.maxContextTokens ?? null;
    if (ctx.contextLimit) {
      const learned = ctx.contextLimit(entry.provider);
      if (learned != null && (lim == null || learned < lim)) lim = learned;
    }
    if (lim != null && tokens > lim) return 'context_limited';
  }
  return null;
}

/**
 * soft skip = 只是冷却中、可以当兜底再试一次；其余 skip 是真的用不了。
 * 注意 'exhausted'（当日额度用尽）**不是** soft skip：它必须保持硬跳过，
 * 否则「估算超上下文上限 → 400 让客户端压缩」的判定会被绕过（见 pool.mjs 的 hardSkipped 检查）。
 */
export function isSoftSkip(reason) {
  return reason === 'cooldown';
}

/**
 * 判断一个上游 429 错误体是不是「额度用尽」——只有这类 429 才应打当日耗尽标记。
 * 并发限流（"concurrent request(s)" / "allows N concurrent"）不意味着额度用尽，
 * 误标会让该上游被整天跳过（实测 GINKA free 就是这样被误杀了一整天）。
 */
export function isExhaustedError(detail = '') {
  const text = String(detail || '');
  if (/concurrent|并发|进行中|wait for your other/i.test(text)) return false;
  return /exhaust|quota|额度|用尽|已用完|没有剩余|insufficient|余额不足|free group.*(exhaust|used up|no quota)/i.test(text);
}

/**
 * 选出本次可用链路。
 * 规则：优先所有非 skip 的条目；若一个可用都没有，则把「仅冷却中」的条目当兜底再试（避免冷却叠加时全线 502）。
 * route.strategy（ordered/free-first/cheapest/smart/round-robin）只重排 attempts 的顺序，
 * 不改变哪些条目可试；缺省 ordered 与旧行为完全一致。
 * @returns {{attempts: object[], hardSkipped: {provider: string, reason: string}[], usedFallback: boolean}}
 */
export function planAttempts(cfg, routeName, ctx = {}) {
  const route = cfg.routes?.[routeName];
  if (!route) return { attempts: [], hardSkipped: [], usedFallback: false };
  const chain = route.chain || [];
  const attempts = [];
  const soft = [];
  const hardSkipped = [];
  const hardIdx = [];
  // paidOnly 路由（付费用户专用）：跳过免费额度类 provider（tier=free / 带账号池 / 带免费窗口），只走付费/兜底槽。
  const isFreeProvider = (name) => {
    const pv = cfg.providers?.[name] || {};
    if (pv.tier === 'free' || pv.tier === 'quota') return true;
    if (pv.accountsKind) return true;
    if (pv.placeholder) return false;
    return false;
  };
  for (let i = 0; i < chain.length; i++) {
    const entry = chain[i];
    const paidSkip = route.paidOnly && isFreeProvider(entry.provider) ? 'paid_only' : '';
    const reason = paidSkip || skipReason(cfg, entry, ctx);
    if (!reason) attempts.push(entry);
    else if (isSoftSkip(reason)) soft.push(entry);
    else { hardSkipped.push({ provider: entry.provider, reason }); hardIdx.push(i); }
  }
  if (attempts.length > 0) {
    const ordered = route.strategy ? applyRouteStrategy(attempts, cfg, { strategy: route.strategy, ctx }) : attempts;
    return { attempts: ordered, hardSkipped, usedFallback: false };
  }
  if (soft.length > 0) {
    const ordered = route.strategy ? applyRouteStrategy(soft, cfg, { strategy: route.strategy, ctx }) : soft;
    return { attempts: ordered, hardSkipped, usedFallback: true };
  }
  // 兜底槽豁免：整条链只剩「估算超上下文上限」挡路、且链上有 provider 配了 truncateOnOverflow（如豆包，
  // 会主动截断最旧历史后作答）时，把最后一个这样的条目放回 attempts 试一次，比直接回 400 逼客户端全量压缩更划算；
  // 中间槽的 context_limited 预判跳过保持不变，没配该标志的照旧跳过（回 400）。
  // 从链尾往前找而不是只看最后一个槽：链尾之后可能还挂着尚未填 key 的付费兜底占位槽（placeholder）。
  for (let i = chain.length - 1; i >= 0; i--) {
    const pv = cfg.providers?.[chain[i].provider];
    if (!pv || pv.truncateOnOverflow !== true) continue;
    const pos = hardIdx.indexOf(i);
    if (pos >= 0 && hardSkipped[pos].reason === 'context_limited') {
      hardSkipped.splice(pos, 1);
      return { attempts: [chain[i]], hardSkipped, usedFallback: true };
    }
  }
  return { attempts: [], hardSkipped, usedFallback: false };
}

/**
 * 解析 Retry-After 头：支持秒数（"120"）和 HTTP 日期两种格式；非法/缺失返回 null。
 * 结果换算为秒，并夹到 [1, maxSeconds]。
 */
export function parseRetryAfter(value, now = Date.now(), maxSeconds = 3600) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s) return null;
  let secs = null;
  if (/^\d+(\.\d+)?$/.test(s)) secs = Math.ceil(Number(s));
  else {
    const t = Date.parse(s);
    if (Number.isFinite(t)) secs = Math.ceil((t - now) / 1000);
  }
  if (secs == null || !Number.isFinite(secs)) return null;
  return Math.min(maxSeconds, Math.max(1, secs));
}

/**
 * 上游非 2xx 响应 → 处理决策。
 * @param {number} status
 * @param {string} detail 响应体片段
 * @param {string|number|null} retryAfter 上游 Retry-After 头（可选；仅对 retry_next 生效）
 * @returns {{action: 'too_long'} | {action: 'retry_next', kind: string, cooldownSeconds: number}}
 */
export function classifyUpstreamError(status, detail = '', retryAfter = null) {
  const text = String(detail || '');
  if (isTooLong(text)) return { action: 'too_long', limit: parseContextLimit(text) };
  const ra = parseRetryAfter(retryAfter);
  if (status === 401 || status === 402 || status === 403) return { action: 'retry_next', kind: 'auth', cooldownSeconds: 60 };
  if (status === 429) return { action: 'retry_next', kind: 'rate', cooldownSeconds: ra ?? 30 };
  if (status >= 500) return { action: 'retry_next', kind: 'server', cooldownSeconds: ra ?? 15 };
  return { action: 'retry_next', kind: 'client', cooldownSeconds: 15 };
}
/**
 * 积分余额快照 → 估算消耗
 *
 * 豆包 / Loomy / MiniMax 当前响应里没有逐请求积分回传，所以这里只做「余额快照差值」估算：
 *   - 周期读取各家只读余额接口（豆包 /admin/balances、Loomy points-summary、MiniMax get_membership_info）
 *   - 余额下降 = 消耗（credits 估算），余额上升 = 补充/签到（只记 added，不算消耗）
 *   - Loomy 的 daily 每日重置：跨北京自然日不比较 daily（避免把重置当成消耗）；permanent 始终比较
 *   - 每家 / 每个账号分开记录，不跨上游合计；账本行标注 estimated:true / source:'balance_delta'
 *   - 失败静默，不影响 pool 主链路；只读余额，不向上游写任何东西
 *
 * 持久化：
 *   - <DATA_DIR>/usage/credit-balance-YYYY-MM-DD.jsonl  快照变化事件账本（北京时间按天）
 *   - <DATA_DIR>/state/credit-balance-state.json        上一次快照（重启后继续差分，不重算 baseline）
 */
import fs from 'node:fs';
import path from 'node:path';
import { usageDay, creditUnitForProvider } from './usage.mjs';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const CREDIT_BALANCE_FILE_RE = /^credit-balance-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_TIMEOUT_MS = 8000;

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(typeof v === 'string' ? v.replace(/,/g, '') : v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function roundCredit(n) {
  return Math.round(n * 1e6) / 1e6;
}

function sanitizeBalances(balances) {
  const out = {};
  if (!balances || typeof balances !== 'object') return out;
  for (const [k, v] of Object.entries(balances)) {
    const n = numOrNull(v);
    if (n !== null) out[k] = n;
  }
  return out;
}

function sameBalances(a, b) {
  const ka = Object.keys(a || {});
  const kb = Object.keys(b || {});
  if (ka.length !== kb.length) return false;
  for (const k of ka) if (a[k] !== b[k]) return false;
  return true;
}

/**
 * 计算两次快照之间的消耗 / 补充。
 * @param {Record<string, number>} prevBalances
 * @param {Record<string, number>} nextBalances
 * @param {number} prevAtMs
 * @param {number} nowMs
 * @returns {{consumed:number, added:number, reset:boolean}}
 */
export function computeCreditDelta(prevBalances, nextBalances, prevAtMs, nowMs) {
  let consumed = 0;
  let added = 0;
  let reset = false;
  const sameDay = Number.isFinite(prevAtMs) && usageDay(prevAtMs) === usageDay(nowMs);
  for (const [key, nextVal] of Object.entries(nextBalances || {})) {
    if (!Number.isFinite(nextVal)) continue;
    const prevVal = prevBalances?.[key];
    if (!Number.isFinite(prevVal)) continue;
    // 每日赠送额度跨天会重置/清零：跨天不比较 daily，避免把重置误算成消耗
    if (key === 'daily' && !sameDay) {
      if (prevVal !== nextVal) reset = true;
      continue;
    }
    const d = nextVal - prevVal;
    if (d < 0) consumed += -d;
    else if (d > 0) added += d;
  }
  return { consumed: roundCredit(consumed), added: roundCredit(added), reset };
}

// ---------------------------------------------------------------------------
// 只读余额采集（全部走 fetchImpl，可离线注入假实现）
// ---------------------------------------------------------------------------

async function fetchJson(fetchImpl, url, init, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, timeoutMs);
  timer.unref?.();
  try {
    const r = await fetchImpl(url, { ...init, signal: ctl.signal });
    if (!r || !r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function resolveFile(dataDir, rel) {
  return path.isAbsolute(rel) ? rel : path.join(dataDir, rel);
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function readLoomyAccounts(dataDir, pv) {
  const list = [];
  if (pv?.accountsFile) list.push(resolveFile(dataDir, pv.accountsFile));
  list.push(
    path.join(dataDir, 'state', 'loomy-accounts.json'),
    path.join(dataDir, 'loomy-accounts.json'),
    path.join(dataDir, 'state', 'loomy-account.json'),
    path.join(dataDir, 'loomy-account.json'),
  );
  const seen = new Set();
  const out = [];
  for (const p of list) {
    if (seen.has(p)) continue;
    seen.add(p);
    const j = readJson(p);
    const arr = Array.isArray(j) ? j : (j && typeof j === 'object' ? [j] : []);
    for (const a of arr) {
      if (a && typeof a === 'object' && (a.session || a.token)) out.push(a);
    }
    if (out.length) break;
  }
  return out;
}

function readMinimaxAccounts(dataDir, pv) {
  const rel = pv?.accountsFile || 'state/minimax-accounts.json';
  const j = readJson(resolveFile(dataDir, rel));
  const arr = Array.isArray(j) ? j : (j && typeof j === 'object' ? [j] : []);
  return arr.filter((a) => a && typeof a === 'object' && (a.accessToken || a.token));
}

/** 豆包：走本地 doubao-proxy 的 /admin/balances（逐槽剩余积分），只读 GET */
export async function collectDoubaoBalances(pv, { fetchImpl = (...a) => fetch(...a), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!pv || !pv.baseUrl) return [];
  const base = String(pv.balanceBase || pv.baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '');
  const j = await fetchJson(fetchImpl, base + '/admin/balances', {
    method: 'GET',
    headers: { accept: 'application/json', ...(pv.apiKey ? { 'x-api-key': pv.apiKey } : {}) },
  }, timeoutMs);
  const slots = Array.isArray(j?.slots) ? j.slots : [];
  const unit = creditUnitForProvider('doubao', pv) || '积分';
  const out = [];
  slots.forEach((s, i) => {
    if (!s || s.loggedIn === false) return;
    const remaining = numOrNull(s.remaining);
    if (remaining === null) return;
    const account = s.slot !== undefined && s.slot !== null ? `slot-${s.slot}` : `slot-${i + 1}`;
    out.push({ provider: 'doubao', account, unit: s.unit || unit, balances: { total: remaining } });
  });
  return out;
}

/** Loomy：逐账号 GET points-summary，记录 permanent 与 daily（daily 跨天不比较） */
export async function collectLoomyBalances(pv, { dataDir, fetchImpl = (...a) => fetch(...a), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const accounts = readLoomyAccounts(dataDir, pv);
  if (!accounts.length) return [];
  const base = String(pv.balanceBase || 'https://loomy.xunfei.cn').replace(/\/+$/, '');
  const unit = creditUnitForProvider('loomy', pv) || '积分';
  const client = String(pv.extraHeaders?.['x-loomy-client'] || 'loomy-desktop/2.0.0');
  const rows = await Promise.all(accounts.map(async (acct, i) => {
    const token = acct.session || acct.token || '';
    if (!token) return null;
    const j = await fetchJson(fetchImpl, base + '/api/workspace/auth/points-summary', {
      method: 'GET',
      headers: { token, accept: 'application/json', 'x-loomy-client': client },
    }, timeoutMs);
    const d = j?.data || {};
    if (d.permanent == null && d.daily == null) return null;
    const balances = {};
    const p = numOrNull(d.permanent);
    const dy = numOrNull(d.daily);
    if (p !== null) balances.permanent = p;
    if (dy !== null) balances.daily = dy;
    if (!Object.keys(balances).length) return null;
    const account = String(acct.userId || acct.phone || `loomy-${i + 1}`);
    return { provider: 'loomy', account, unit, balances };
  }));
  return rows.filter(Boolean);
}

/** MiniMax：逐账号 POST get_membership_info（只读查询），记录 total_remaining_amount */
export async function collectMinimaxBalances(pv, { dataDir, fetchImpl = (...a) => fetch(...a), timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const accounts = readMinimaxAccounts(dataDir, pv);
  if (!accounts.length) return [];
  const base = String(pv.balanceBase || 'https://agent.minimax.cn').replace(/\/+$/, '');
  const unit = creditUnitForProvider('minimax', pv) || '积分';
  const rows = await Promise.all(accounts.map(async (acct, i) => {
    const token = acct.accessToken || acct.token || '';
    if (!token) return null;
    const j = await fetchJson(fetchImpl, base + '/matrix/api/v1/commerce/get_membership_info', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json' },
      body: '{}',
    }, timeoutMs);
    if (!j) return null;
    const s = j.op_credit_summary || {};
    const raw = s.total_remaining_amount ?? j.total_remains_credit;
    const n = numOrNull(raw);
    if (n === null) return null;
    const account = String(acct.uid || acct.name || acct.email || `minimax-${i + 1}`);
    return { provider: 'minimax', account, unit, balances: { total: n } };
  }));
  return rows.filter(Boolean);
}

/**
 * 按配置收集所有支持的上游余额快照（每家独立、失败静默）。
 * @returns {Promise<Array<{provider:string,account:string,unit:string,balances:Record<string,number>}>>}
 */
export async function collectBalanceObservations(cfg, { dataDir, fetchImpl = (...a) => fetch(...a), timeoutMs } = {}) {
  const providers = cfg?.providers || {};
  const jobs = [];
  const timeoutOf = (pv) => {
    const n = Number(pv?.balanceTimeoutMs);
    return Number.isFinite(n) && n > 0 ? n : (Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS);
  };
  if (providers.doubao) {
    const pv = providers.doubao;
    jobs.push(collectDoubaoBalances(pv, { fetchImpl, timeoutMs: timeoutOf(pv) }).catch(() => []));
  }
  if (providers.loomy) {
    const pv = providers.loomy;
    jobs.push(collectLoomyBalances(pv, { dataDir, fetchImpl, timeoutMs: timeoutOf(pv) }).catch(() => []));
  }
  if (providers.minimax) {
    const pv = providers.minimax;
    jobs.push(collectMinimaxBalances(pv, { dataDir, fetchImpl, timeoutMs: timeoutOf(pv) }).catch(() => []));
  }
  const groups = await Promise.all(jobs);
  return groups.flat();
}

// ---------------------------------------------------------------------------
// 快照跟踪器：差分 → 持久化事件账本 → 按范围聚合
// ---------------------------------------------------------------------------

export function createCreditBalanceTracker({
  dataDir,
  getCfg,
  fetchImpl = (...a) => fetch(...a),
  now = () => Date.now(),
  retentionDays = DEFAULT_RETENTION_DAYS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const dir = path.join(dataDir, 'usage');
  const statePath = path.join(dataDir, 'state', 'credit-balance-state.json');
  const keepDays = Number.isFinite(Number(retentionDays)) ? Math.max(0, Math.floor(Number(retentionDays))) : DEFAULT_RETENTION_DAYS;
  let state = loadState();
  let lastPruneDay = '';
  let inFlight = null;

  function loadState() {
    const j = readJson(statePath);
    if (j && j.snapshots && typeof j.snapshots === 'object' && !Array.isArray(j.snapshots)) return j.snapshots;
    return {};
  }

  function saveState() {
    try {
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: new Date(now()).toISOString(), snapshots: state }, null, 2), 'utf8');
      fs.renameSync(tmp, statePath);
    } catch {}
  }

  function listFiles() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names) {
      const m = CREDIT_BALANCE_FILE_RE.exec(name);
      if (!m) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      out.push({ day: m[1], file: full });
    }
    out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    return out;
  }

  function prune() {
    if (!(keepDays > 0)) return [];
    const cutoff = usageDay(now() - (keepDays - 1) * DAY_MS);
    const removed = [];
    for (const f of listFiles()) {
      if (f.day < cutoff) {
        try { fs.unlinkSync(f.file); removed.push(f.day); } catch {}
      }
    }
    return removed;
  }

  function appendEvent(row) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      const day = usageDay(row.at);
      fs.appendFileSync(path.join(dir, `credit-balance-${day}.jsonl`), JSON.stringify(row) + '\n', 'utf8');
      if (lastPruneDay !== day) { lastPruneDay = day; prune(); }
    } catch {}
  }

  /**
   * 记录一批余额观测（不联网，测试可直接调用）。
   * @param {Array<{provider:string,account:string,unit?:string,balances:Record<string,number>}>} observations
   */
  function recordObservations(observations, { at } = {}) {
    const atMs = at !== null && at !== undefined && Number.isFinite(Number(at)) ? Number(at) : now();
    const events = [];
    if (!Array.isArray(observations)) return events;
    let stateDirty = false;
    for (const obs of observations) {
      if (!obs || typeof obs !== 'object') continue;
      const provider = String(obs.provider || '');
      const account = String(obs.account || '');
      if (!provider || !account) continue;
      const balances = sanitizeBalances(obs.balances);
      if (!Object.keys(balances).length) continue;
      const unit = obs.unit ? String(obs.unit) : (creditUnitForProvider(provider) || null);
      const key = `${provider}:${account}`;
      const prev = state[key] && typeof state[key] === 'object' ? state[key] : null;
      const prevBalances = prev?.balances && typeof prev.balances === 'object' ? prev.balances : null;
      let kind = 'baseline';
      let consumed = 0;
      let added = 0;
      let reset = false;
      let eventRow = null;
      if (!prevBalances) {
        eventRow = {
          at: atMs, iso: new Date(atMs).toISOString(), provider, account, unit,
          source: 'balance_delta', estimated: true, kind: 'baseline',
          balances, prevBalances: null, consumed: 0, added: 0, reset: false,
        };
      } else if (!sameBalances(prevBalances, balances) || unit !== (prev.unit || unit)) {
        const d = computeCreditDelta(prevBalances, balances, Number(prev.at) || 0, atMs);
        consumed = d.consumed;
        added = d.added;
        reset = d.reset;
        kind = consumed > 0 && added > 0 ? 'mixed'
          : consumed > 0 ? 'decrease'
            : added > 0 ? 'increase'
              : reset ? 'reset' : 'changed';
        eventRow = {
          at: atMs, iso: new Date(atMs).toISOString(), provider, account, unit,
          source: 'balance_delta', estimated: true, kind,
          balances, prevBalances, consumed, added, reset,
        };
      }
      state[key] = { at: atMs, provider, account, unit, balances, day: usageDay(atMs) };
      stateDirty = true;
      if (eventRow) {
        appendEvent(eventRow);
        events.push(eventRow);
      }
    }
    if (stateDirty) saveState();
    return events;
  }

  async function collectOnce() {
    let cfg = {};
    try { cfg = getCfg() || {}; } catch { cfg = {}; }
    const observations = await collectBalanceObservations(cfg, { dataDir, fetchImpl, timeoutMs });
    const events = recordObservations(observations);
    return { observations: observations.length, events };
  }

  /** 拉取一次余额并记账；并发调用复用同一个 in-flight，失败静默返回 ok:false */
  function refresh() {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const r = await collectOnce();
        return { ok: true, observations: r.observations, events: r.events };
      } catch (e) {
        return { ok: false, observations: 0, events: [], error: String(e?.message || e) };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  /**
   * 按时间范围聚合估算消耗（每家独立，不跨上游合计）。
   * @param {{sinceMs?:number|null, untilMs?:number|null}} [opts]
   */
  function summary({ sinceMs = null, untilMs = null } = {}) {
    const since = sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs)) ? Number(sinceMs) : null;
    const until = untilMs !== null && untilMs !== undefined && Number.isFinite(Number(untilMs)) ? Number(untilMs) : null;
    const groups = new Map();
    for (const f of listFiles()) {
      let text = '';
      try { text = fs.readFileSync(f.file, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const atMs = typeof row.at === 'number' ? row.at : Date.parse(row.iso || '');
        if (!Number.isFinite(atMs)) continue;
        if (since !== null && atMs < since) continue;
        if (until !== null && atMs >= until) continue;
        const provider = String(row.provider || '');
        if (!provider) continue;
        let g = groups.get(provider);
        if (!g) {
          g = {
            provider, unit: null, estimated: true, source: 'balance_delta',
            credits: 0, added: 0, samples: 0, observations: 0, accounts: new Set(), lastAt: 0,
          };
          groups.set(provider, g);
        }
        if (row.unit) g.unit = String(row.unit);
        const consumed = numOrNull(row.consumed) ?? 0;
        const added = numOrNull(row.added) ?? 0;
        g.credits += consumed;
        g.added += added;
        g.observations += 1;
        if (consumed > 0) g.samples += 1;
        if (row.account) g.accounts.add(String(row.account));
        if (atMs > g.lastAt) g.lastAt = atMs;
      }
    }
    return [...groups.values()].map((g) => ({
      provider: g.provider,
      unit: g.unit || creditUnitForProvider(g.provider) || null,
      estimated: true,
      source: 'balance_delta',
      credits: roundCredit(g.credits),
      added: roundCredit(g.added),
      samples: g.samples,
      observations: g.observations,
      accounts: g.accounts.size,
      lastAt: g.lastAt || null,
    })).sort((a, b) => (b.credits - a.credits) || a.provider.localeCompare(b.provider));
  }

  return { refresh, collectOnce, recordObservations, summary, statePath, ledgerDir: dir };
}

/**
 * 把余额快照估算合并进 usageStore.summary() 的结果：
 *   - 不改 totals / byDay / byModel / byAccount / byRoute 的积分口径（本来就没有跨上游积分合计）
 *   - creditsByProvider 中上游已回传逐请求精确积分的 provider（如 WorkBuddy）保持 credits / source:'upstream'，
 *     估算只放到 estimate 字段，绝不被覆盖
 *   - 没有上游逐请求积分但有估算的 provider：credits 用估算值，estimated:true / source:'balance_delta'
 *   - 两者都没有：保持没有估算字段（UI 显示「未回传」而不是 0）
 *   - 只有估算、时间段内没有请求记录的 provider 也会在 creditsByProvider 中单独出现
 */
export function applyCreditEstimates(summary, estimates) {
  const list = Array.isArray(estimates) ? estimates : [];
  const estByProvider = new Map(list.map((e) => [String(e.provider), e]));
  const baseCredits = Array.isArray(summary?.creditsByProvider) ? summary.creditsByProvider : [];
  const seen = new Set();
  const creditsByProvider = baseCredits.map((item) => {
    seen.add(item.provider);
    const est = estByProvider.get(item.provider);
    if (!est) return item;
    if (Number(item.creditRequests) > 0) {
      return { ...item, source: 'upstream', estimated: false, estimate: { ...est } };
    }
    return {
      ...item,
      credits: est.credits,
      creditRequests: Number(item.creditRequests) || 0,
      unit: item.unit || est.unit || null,
      source: 'balance_delta',
      estimated: true,
      estimatedSamples: est.samples,
      estimatedObservations: est.observations,
      estimatedAccounts: est.accounts,
      estimatedAdded: est.added,
      estimatedLastAt: est.lastAt,
    };
  });
  for (const est of list) {
    if (seen.has(est.provider)) continue;
    creditsByProvider.push({
      provider: est.provider,
      unit: est.unit || creditUnitForProvider(est.provider) || null,
      requests: 0,
      creditRequests: 0,
      credits: est.credits,
      source: 'balance_delta',
      estimated: true,
      estimatedSamples: est.samples,
      estimatedObservations: est.observations,
      estimatedAccounts: est.accounts,
      estimatedAdded: est.added,
      estimatedLastAt: est.lastAt,
    });
  }
  const byProvider = Array.isArray(summary?.byProvider)
    ? summary.byProvider.map((p) => {
      const est = estByProvider.get(p.name);
      if (!est) return p;
      if (Number(p.creditRequests) > 0) return { ...p, creditSource: 'upstream', estimated: false, estimate: { ...est } };
      return {
        ...p,
        credits: est.credits,
        creditUnit: p.creditUnit || est.unit || null,
        creditSource: 'balance_delta',
        estimated: true,
        estimatedSamples: est.samples,
        estimatedObservations: est.observations,
        estimatedAccounts: est.accounts,
      };
    })
    : summary?.byProvider;
  return { ...summary, creditsByProvider, ...(byProvider ? { byProvider } : {}) };
}

/**
 * 北京时间范围工具：给 /admin/usage 的 range（ISO since/until）转成 tracker.summary 用的毫秒边界。
 * 无边界（days=0 全部）返回 null。
 */
export function rangeMsFromSummaryRange(range) {
  if (!range || typeof range !== 'object') return { sinceMs: null, untilMs: null };
  const sinceMs = range.since ? Date.parse(range.since) : null;
  const untilMs = range.until ? Date.parse(range.until) : null;
  return {
    sinceMs: Number.isFinite(sinceMs) ? sinceMs : null,
    untilMs: Number.isFinite(untilMs) ? untilMs : null,
  };
}

export { BEIJING_OFFSET_MS };

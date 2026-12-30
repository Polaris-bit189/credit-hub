/**
 * 多账号池：minimax / loomy 这类「直连上游、多账号存 state/*.json」的 provider 用。
 *
 * - 读账号文件（minimax: state/minimax-accounts.json；loomy: state/loomy-accounts.json，缺了回落单号文件）
 * - 按余额缓存排序选号（余额高的优先；粘性号优先；冷却中的号过滤掉）
 * - 余额已知为 0 的号直接打 zero_credit 标签跳过（不再白跑一次 402），余额接口失败按未知处理（排最后），沿用旧缓存，不阻塞选号
 * - minimax 的 accessToken 临期/401 时用 refreshToken 刷新并原子写回账号文件
 *
 * 只在 provider 配置了 accountsKind 时生效；没配的 provider pool 仍走单 key 路径。
 */
import fs from 'node:fs';
import path from 'node:path';

const MINIMAX_BALANCE_BASE = 'https://agent.minimax.cn';
const LOOMY_BALANCE_BASE = 'https://loomy.xunfei.cn';
const LOOMY_CLIENT = 'loomy-desktop/2.0.0';

/** 账号对象里「用户」的稳定 key / 展示名 / token */
function fieldsOf(kind, a) {
  if (kind === 'minimax') {
    return { key: String(a.uid || a.name || ''), label: a.name || a.uid || '', token: a.accessToken || a.token || '' };
  }
  return { key: String(a.userId || a.phone || ''), label: a.phone || a.userId || '', token: a.session || a.token || '' };
}

/** 余额已知且 ≤ 0（积分归零）：打 zero_credit 标签，选号时直接跳过（等余额缓存 TTL 过期后会重新查） */
export function isZeroCredit(balances, key) {
  const b = balances?.[key];
  return typeof b === 'number' && Number.isFinite(b) && b <= 0;
}

/**
 * 纯函数：把候选账号按「粘性优先 → 余额降序 → 未知垫底 → 文件顺序」排好，过滤冷却中的号和积分归零的号。
 * @param {Array<{key:string,label:string,token:string,expiresAt?:string,raw?:object}>} accounts
 * @param {{preferredKey?:string, balances?:Record<string,number>, isCooled?:(key:string)=>boolean, skipZero?:boolean}} opts
 */
export function orderCandidates(accounts, { preferredKey = '', balances = {}, isCooled = () => false, skipZero = true } = {}) {
  const known = (k) => typeof balances[k] === 'number' && Number.isFinite(balances[k]);
  const zero = (k) => skipZero && isZeroCredit(balances, k);
  // 用下标做稳定排序的 tie-break（同余额保持文件顺序）
  const idx = new Map(accounts.map((a, i) => [a.key, i]));
  return accounts
    .filter((a) => a && a.key && !isCooled(a.key) && !zero(a.key))
    .sort((x, y) => {
      if (preferredKey) {
        const px = x.key === preferredKey ? 0 : 1, py = y.key === preferredKey ? 0 : 1;
        if (px !== py) return px - py;
      }
      const kx = known(x.key), ky = known(y.key);
      if (kx !== ky) return kx ? -1 : 1;
      if (kx && ky && balances[x.key] !== balances[y.key]) return balances[y.key] - balances[x.key];
      return idx.get(x.key) - idx.get(y.key);
    });
}

/** 原子写：tmp + rename（中途崩不会写坏原文件） */
function writeFileAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now();
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

export function createAccountPool({ dataDir, fetchImpl = (...args) => fetch(...args), now = () => Date.now(), balanceTtlMs = 60 * 1000 } = {}) {
  /** provider -> { kind, file }（file 为绝对路径） */
  const providers = new Map();
  /** `${provider}:${key}` -> { at, balance, inflight } */
  const balances = new Map();
  /** 账号文件读盘缓存：file -> { mtimeMs, size, accounts: raw[] } */
  const fileCache = new Map();

  function register(provider, pv) {
    if (!pv || !pv.accountsKind) return false;
    const rel = pv.accountsFile || (pv.accountsKind === 'minimax' ? 'state/minimax-accounts.json' : 'state/loomy-accounts.json');
    providers.set(provider, {
      kind: pv.accountsKind,
      file: path.isAbsolute(rel) ? rel : path.join(dataDir, rel),
    });
    return true;
  }

  /** 读账号文件（原始对象数组）。文件缺失返回 []；loomy 数组缺失/为空时回落单号文件 */
  function readRaw(provider) {
    const meta = providers.get(provider);
    if (!meta) return [];
    const { kind, file } = meta;
    let st = null;
    try { st = fs.statSync(file); } catch {}
    if (st) {
      const hit = fileCache.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.accounts;
      try {
        const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
        const accounts = Array.isArray(arr) ? arr : (arr && typeof arr === 'object' ? [arr] : []);
        fileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, accounts });
        return accounts;
      } catch { return []; }
    }
    if (kind === 'loomy') {
      for (const p of [path.join(dataDir, 'state', 'loomy-account.json'), path.join(dataDir, 'loomy-account.json')]) {
        try {
          const one = JSON.parse(fs.readFileSync(p, 'utf8'));
          if (one && typeof one === 'object') return [one];
        } catch {}
      }
    }
    return [];
  }

  /** 读盘 + 规范化为候选（过滤没 token 的） */
  function accountsOf(provider) {
    const meta = providers.get(provider);
    if (!meta) return [];
    const out = [];
    for (const a of readRaw(provider)) {
      if (!a || typeof a !== 'object') continue;
      const f = fieldsOf(meta.kind, a);
      if (!f.key || !f.token) continue;
      out.push({ key: f.key, label: f.label, token: f.token, expiresAt: a.expiresAt || null, raw: a });
    }
    return out;
  }

  async function fetchBalance(kind, acct, base) {
    const root = String(base || (kind === 'minimax' ? MINIMAX_BALANCE_BASE : LOOMY_BALANCE_BASE)).replace(/\/+$/, '');
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, 2500);
    try {
      if (kind === 'minimax') {
        const r = await fetchImpl(root + '/matrix/api/v1/commerce/get_membership_info', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + acct.token, 'content-type': 'application/json', accept: 'application/json' },
          body: '{}',
          signal: ctl.signal,
        });
        if (!r.ok) return null;
        const j = await r.json().catch(() => null);
        const s = j?.op_credit_summary || {};
        // 字段缺失按「未知」处理（null），不能兜底成 0——否则会被当成积分归零直接跳过
        const raw = s.total_remaining_amount ?? j?.total_remains_credit;
        if (raw == null) return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : null;
      }
      const r = await fetchImpl(root + '/api/workspace/auth/points-summary', {
        headers: { token: acct.token, accept: 'application/json', 'x-loomy-client': LOOMY_CLIENT },
        signal: ctl.signal,
      });
      if (!r.ok) return null;
      const j = await r.json().catch(() => null);
      const d = j?.data || {};
      if (d.permanent == null && d.daily == null) return null;
      const n = Number(d.permanent || 0) + Number(d.daily || 0);
      return Number.isFinite(n) ? n : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
  }

  /** 取某号余额：TTL 内复用缓存；in-flight 去重；失败沿用旧缓存；未知返回 null */
  function balanceOf(provider, acct, pv = {}) {
    const k = provider + ':' + acct.key;
    const hit = balances.get(k);
    const t = now();
    const ttl = Number.isFinite(pv.balanceTtlMs) ? pv.balanceTtlMs : balanceTtlMs;
    if (hit && t - hit.at < ttl && hit.balance !== undefined) return Promise.resolve(hit.balance);
    if (hit && hit.inflight) return hit.inflight;
    const meta = providers.get(provider);
    const inflight = fetchBalance(meta?.kind, acct, pv.balanceBase).then((b) => {
      const prev = balances.get(k);
      const val = (typeof b === 'number' && Number.isFinite(b)) ? b : (prev && typeof prev.balance === 'number' ? prev.balance : undefined);
      balances.set(k, { at: t, balance: val, inflight: null });
      return val ?? null;
    }).catch(() => {
      const prev = balances.get(k);
      balances.set(k, { at: t, balance: prev?.balance, inflight: null });
      return prev?.balance ?? null;
    });
    balances.set(k, { at: hit?.at || 0, balance: hit?.balance, inflight });
    return inflight;
  }

  async function candidates(provider, pv, { preferredKey = '', isCooled = () => false } = {}) {
    if (!pv || !pv.accountsKind) return null;
    register(provider, pv);
    const accounts = accountsOf(provider);
    if (!accounts.length) return null; // 没账号文件 / 没有效 token → 回落单 key 路径
    const bal = {};
    await Promise.all(accounts.map(async (a) => {
      const b = await balanceOf(provider, a, pv);
      if (typeof b === 'number' && Number.isFinite(b)) bal[a.key] = b;
    }));
    const list = orderCandidates(accounts, { preferredKey, balances: bal, isCooled });
    // 被跳过的号分类（给调用方打标签/日志用）：积分归零 vs 冷却中
    const skipped = { zeroCredit: [], cooled: [] };
    for (const a of accounts) {
      if (isZeroCredit(bal, a.key)) skipped.zeroCredit.push(a.key);
      else if (isCooled(a.key)) skipped.cooled.push(a.key);
    }
    return { list, skipped };
  }

  function balance(provider, key) {
    const hit = balances.get(provider + ':' + key);
    return hit && typeof hit.balance === 'number' ? hit.balance : null;
  }

  /** 原子更新账号文件里某号的字段（refresh 用）；找不到该号返回 false */
  function updateAccount(provider, key, patch) {
    const meta = providers.get(provider);
    if (!meta) return false;
    let arr;
    try { arr = JSON.parse(fs.readFileSync(meta.file, 'utf8')); } catch { return false; }
    if (!Array.isArray(arr)) return false;
    let changed = false;
    for (const a of arr) {
      if (!a || typeof a !== 'object') continue;
      if (fieldsOf(meta.kind, a).key !== key) continue;
      Object.assign(a, patch);
      changed = true;
    }
    if (changed) { try { writeFileAtomic(meta.file, JSON.stringify(arr, null, 2) + '\n'); } catch {} }
    return changed;
  }

  /**
   * 确保 token 可用：minimax 号过期/临期前 5 分钟或 force 时调 refresh（写回账号文件）。
   * @returns {Promise<string>} 可用 token；无 refreshToken 时原样返回；刷新失败抛错
   */
  async function ensureFreshToken(provider, acct, { force = false, marginMs = 5 * 60 * 1000 } = {}) {
    if (!acct || !acct.token) throw new Error('no token');
    const meta = providers.get(provider);
    if (!meta || meta.kind !== 'minimax') return acct.token;
    const exp = acct.expiresAt ? Date.parse(acct.expiresAt) : 0;
    const need = force || !exp || exp - now() < marginMs;
    if (!need) return acct.token;
    const rt = acct.raw?.refreshToken;
    if (!rt) return acct.token;
    const mod = await import('../minimax-auth.mjs');
    const r = await mod.refreshMiniMaxToken(rt);
    const expiresAt = new Date(now() + (Number(r.expiresIn) || 3600) * 1000).toISOString();
    acct.token = r.accessToken;
    acct.expiresAt = expiresAt;
    if (acct.raw) { acct.raw.accessToken = r.accessToken; if (r.refreshToken) acct.raw.refreshToken = r.refreshToken; acct.raw.expiresAt = expiresAt; }
    updateAccount(provider, acct.key, { accessToken: r.accessToken, refreshToken: r.refreshToken || rt, expiresAt });
    return r.accessToken;
  }

  /** 后台任务：刷新所有临期（< marginMs）号并写回文件；返回刷新成功的 key 列表 */
  async function refreshExpiring(provider = 'minimax', { marginMs = 30 * 60 * 1000 } = {}) {
    if (!providers.has(provider)) register(provider, { accountsKind: provider });
    const refreshed = [];
    for (const acct of accountsOf(provider)) {
      const exp = acct.expiresAt ? Date.parse(acct.expiresAt) : 0;
      if (exp && exp - now() >= marginMs) continue;
      try { await ensureFreshToken(provider, acct, { marginMs }); refreshed.push(acct.key); }
      catch (e) { console.error('[accountPool] refresh failed ' + provider + '#' + acct.key + ': ' + (e?.message || e)); }
    }
    return refreshed;
  }

  /** 给 /admin/metrics：每 provider 的账号态（不含 token） */
  function snapshot() {
    const out = {};
    for (const [provider, meta] of providers) {
      out[provider] = {
        kind: meta.kind,
        accounts: accountsOf(provider).map((a) => {
          const b = balance(provider, a.key);
          return { key: a.key, label: a.label, expiresAt: a.expiresAt || null, balance: b, zeroCredit: typeof b === 'number' && b <= 0 };
        }),
      };
    }
    return out;
  }

  function reset() { balances.clear(); }

  return { register, candidates, balance, updateAccount, ensureFreshToken, refreshExpiring, snapshot, reset };
}

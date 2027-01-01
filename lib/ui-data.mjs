/**
 * 管理页 /ui-data 的聚合服务：把各下游的模型清单、账号余额、签到状态汇总成一份 JSON。
 * 每一路都有 TTL 缓存（/ui-data 每 3 秒被轮询一次，不能每次都回源）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { maskKey } from './http-util.mjs';

export function createUiService({ getCfg, describeRoutes, isGinkaExhausted, stateDir, wbBase = 'http://127.0.0.1:3088', dbBase = 'http://127.0.0.1:8791', getSelfcheck = null, usageToday = null, fetchImpl = (...args) => fetch(...args) }) {
  const uiCache = new Map(); // key -> { at, value, inflight }

  function clearCache() {
    uiCache.clear();
  }

  // 始终返回 Promise（命中缓存时也包成 Promise），调用方统一用 await / .then。
  // loader 自己 catch 后返回 fallback 的「降级值」不能被当作成功值缓存整段 TTL
  // （否则下游一次抖动会让 ui-data 长时间停在空数据上）。
  // loader 返回 { __fallback: true, value } 时：值照常返回，但不写缓存。
  async function cached(key, ttlMs, loader) {
    const hit = uiCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < ttlMs && hit.value !== undefined) return hit.value;
    if (hit && hit.inflight) return hit.inflight;
    const inflight = loader().then((v) => {
      const degraded = !!(v && typeof v === 'object' && v.__fallback === true);
      const value = degraded ? v.value : v;
      if (degraded) uiCache.delete(key);
      else uiCache.set(key, { at: Date.now(), value, inflight: null });
      return value;
    }).catch(() => {
      uiCache.delete(key);
      return null;
    });
    uiCache.set(key, { at: hit ? hit.at : 0, value: hit ? hit.value : undefined, inflight });
    return inflight;
  }

  /** 拿 workbuddy 面板的 session cookie（免密模式 POST /login 空提交） */
  async function wbCookie() {
    const r = await fetchImpl(wbBase + '/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'admin', encrypted_password: '' }) });
    const sc = r.headers.get('set-cookie') || '';
    return sc.split(';')[0];
  }

  function wbModels() {
    return cached('wbModels', 300000, async () => {
      try {
        const ck = await wbCookie();
        const r = await fetchImpl(wbBase + '/codebuddyFE/models', { headers: { cookie: ck } });
        return await r.json();
      } catch { return { models: [] }; }
    }).then((v) => v || { models: [] });
  }

  function wbAccounts() {
    // 余额（billing）变化不算快，缓存 15 秒
    return cached('wbAccounts', 15000, async () => {
      try {
        const ck = await wbCookie();
        const r = await fetchImpl(wbBase + '/codebuddyFE/billing/status', { headers: { cookie: ck } });
        return await r.json();
      } catch { return { accounts: [] }; }
    }).then((v) => v || { accounts: [] });
  }

  /** 下游豆包反代的 key 从 config.json 的 providers.doubao.apiKey 读，不再写死 */
  function dbKey() {
    try { return getCfg().providers?.doubao?.apiKey || ''; } catch { return ''; }
  }

  function doubaoModels() {
    return cached('doubaoModels', 300000, async () => {
      try { const r = await fetchImpl(dbBase + '/v1/models', { headers: { 'x-api-key': dbKey() } }); return await r.json(); }
      catch { return { data: [] }; }
    }).then((v) => v || { data: [] });
  }

  function doubaoBalances() {
    // 豆包积分变化慢（且余额接口本身约 0.15s），缓存 10 秒
    return cached('doubaoBalances', 10000, async () => {
      try { const r = await fetchImpl(dbBase + '/admin/balances', { headers: { 'x-api-key': dbKey() } }); return await r.json(); }
      catch { return { slots: [] }; }
    }).then((v) => v || { slots: [] });
  }

  /** 豆包 CLI（ACP · 槽 B 账号登录状态 /admin/accounts）；失败回退空账号 */
  function doubaoCliAccounts() {
    return cached('doubaoCliAccounts', 10000, async () => {
      try { const r = await fetchImpl(dbBase + '/admin/accounts', { headers: { 'x-api-key': dbKey() } }); return await r.json(); }
      catch { return { accounts: [], cliInstalled: null }; }
    }).then((v) => v || { accounts: [], cliInstalled: null });
  }

  /** 豆包用量摘要（/admin/usage?days=7）；失败回退零摘要（降级：值照常返回，但不写缓存） */
  function doubaoUsage() {
    const fallback = { days: 7, total: 0, ok: 0, errors: 0 };
    return cached('doubaoUsage', 30000, async () => {
      try {
        const r = await fetchImpl(dbBase + '/admin/usage?days=7', { headers: { 'x-api-key': dbKey() } });
        if (!r.ok) return { __fallback: true, value: fallback };
        return await r.json();
      } catch { return { __fallback: true, value: fallback }; }
    }).then((v) => v || fallback);
  }

  /** 豆包目录摘要（/admin/models，合并视图）；失败回退空目录（降级：值照常返回，但不写缓存） */
  function doubaoCatalog() {
    const fallback = { count: 0, models: [] };
    return cached('doubaoCatalog', 300000, async () => {
      try {
        const r = await fetchImpl(dbBase + '/admin/models', { headers: { 'x-api-key': dbKey() } });
        if (!r.ok) return { __fallback: true, value: fallback };
        return await r.json();
      } catch { return { __fallback: true, value: fallback }; }
    }).then((v) => v || fallback);
  }

  /** Loomy 账号与积分（读 state/loomy-account.json 的 session + workspace 积分接口） */
  function loomyAccountPath() { return path.join(stateDir, "..", "state", "loomy-account.json"); }
  function loomySummary() {
    return cached("loomySummary", 30000, async () => {
      let list = [];
      for (const p of [path.join(stateDir, "loomy-accounts.json"), path.join(stateDir, "..", "state", "loomy-accounts.json")]) {
        try { const arr = JSON.parse(fs.readFileSync(p, "utf8")); if (Array.isArray(arr)) { list = arr.filter((x) => x && x.session); break; } } catch {}
      }
      if (!list.length) {
        for (const p of [path.join(stateDir, "loomy-account.json"), path.join(stateDir, "..", "state", "loomy-account.json")]) {
          try { const one = JSON.parse(fs.readFileSync(p, "utf8")); if (one && one.session) { list = [one]; break; } } catch {}
        }
      }
      if (!list.length) return { accounts: [], models: [] };
      const accounts = [];
      let models = [];
      for (const acct of list) {
        try {
          const r = await fetch("https://loomy.xunfei.cn/api/workspace/auth/points-summary", { headers: { token: acct.session, accept: "application/json", "x-loomy-client": "loomy-desktop/2.0.0" } });
          const j = await r.json();
          const d = j?.data || {};
          accounts.push({ userId: acct.userId || "", phone: acct.phone ? (String(acct.phone).slice(0, 3) + "****" + String(acct.phone).slice(-4)) : "", permanent: Number(d.permanent || 0), daily: Number(d.daily || 0), dailyCheckIn: d.dailyCheckIn || null, savedAt: acct.savedAt || null });
        } catch { accounts.push({ userId: acct.userId || "", phone: acct.phone ? (String(acct.phone).slice(0, 3) + "****" + String(acct.phone).slice(-4)) : "", permanent: 0, daily: 0, dailyCheckIn: null, savedAt: acct.savedAt || null, error: "积分查询失败" }); }
      }
      const first = list[0];
      try {
        const mr = await fetch("https://loomyad.xunfei.cn/api/v1/desktop/models", { headers: { accept: "application/json", authorization: "Bearer " + first.session, "x-loomy-client": "loomy-desktop/2.0.0" } });
        const mj = await mr.json();
        models = (mj?.data || []).filter((m) => m && m.capabilities && m.capabilities.function_calling).map((m) => ({ id: m.id, name: m.name, multiplier: m.display_multiplier }));
      } catch {}
      return { accounts, models };
    }).then((v) => v || { accounts: [], models: [] });
  }

  /** MiniMax 多账号：读 state/minimax-accounts.json，逐号查额度（Anthropic 风格接口的 matrix 余额） */
  function minimaxSummary() {
    return cached("minimaxSummary", 30000, async () => {
      const p = path.join(stateDir, "minimax-accounts.json");
      let list = [];
      try { const arr = JSON.parse(fs.readFileSync(p, "utf8")); if (Array.isArray(arr)) list = arr.filter((x) => x && x.accessToken); } catch {}
      const accounts = [];
      for (const a of list) {
        let credit = null;
        try {
          const r = await fetch("https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info", { method: "POST", headers: { authorization: "Bearer " + a.accessToken, "content-type": "application/json", accept: "application/json" }, body: "{}" });
          const j = await r.json();
          const s = j?.op_credit_summary || {};
          credit = Number(s.total_remaining_amount ?? j?.total_remains_credit ?? 0);
        } catch {}
        accounts.push({ uid: a.uid || "", name: a.name || "", email: a.email || "", credit, expiresAt: a.expiresAt || null, savedAt: a.savedAt || null });
      }
      return { accounts };
    }).then((v) => v || { accounts: [] });
  }

  /** 付费兜底槽（placeholder provider）列表：给 /ui 的编辑表单用（key 只给掩码） */
  function placeholders() {
    let cfg;
    try { cfg = getCfg(); } catch { return []; }
    return Object.entries(cfg?.providers || {})
      .filter(([, pv]) => pv && pv.placeholder)
      .map(([name, pv]) => ({ name, baseUrl: pv.baseUrl || '', model: pv.model || '', hasKey: !!pv.apiKey, keyMask: maskKey(pv.apiKey), note: pv.note || '' }));
  }

  function loadCheckinState() {
    try {
      const files = fs.readdirSync(stateDir).filter((f) => f.startsWith('checkin-')).sort();
      if (files.length === 0) return {};
      return JSON.parse(fs.readFileSync(path.join(stateDir, files.at(-1)), 'utf8'));
    } catch { return {}; }
  }

  async function data() {
    const cfg = getCfg();
    const routes = describeRoutes(cfg);
    const [wm, wa, dm, db, dcli, du, dc, lm, mm] = await Promise.all([wbModels(), wbAccounts(), doubaoModels(), doubaoBalances(), doubaoCliAccounts(), doubaoUsage(), doubaoCatalog(), loomySummary(), minimaxSummary()]);
    let usage = null;
    try { const t = usageToday ? usageToday() : null; if (t) usage = { today: t }; } catch {}
    return {
      at: new Date().toISOString(),
      routes,
      ...(usage ? { usage } : {}),
      ginkaExhaustedToday: isGinkaExhausted(),
      workbuddy: { models: wm.models || [], accounts: wa.accounts || [] },
      doubao: {
        models: dm.data || [],
        slots: db.slots || [],
        cliAccounts: dcli.accounts || [],
        cliInstalled: typeof dcli.cliInstalled === 'boolean' ? dcli.cliInstalled : null,
        cliPath: dcli.cliPath || '',
        defaultLoggedIn: !!dcli.defaultLoggedIn,
        baseUrl: dbBase,
        usage: du,
        catalog: dc,
      },
      loomy: { accounts: lm.accounts, models: lm.models },
      minimax: { accounts: mm.accounts },
      apikey: placeholders(),
      checkin: loadCheckinState(),
      selfcheck: loadSelfcheck(),
    };
  }

  function loadSelfcheck() {
    try { return getSelfcheck ? getSelfcheck() : null; } catch { return null; }
  }

  return { data, clearCache };
}
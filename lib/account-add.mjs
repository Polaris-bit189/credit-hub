/**
 * 账号添加 / 移除：管理页「添加账号」弹窗的后端（契约见 docs/account-add-api.md）。
 *
 * 每个源各自的落盘位置：
 *   minimax   state/minimax-accounts.json     按 uid 合并
 *   loomy     state/loomy-accounts.json       按 userId 或 phone 合并（微信路径没有 phone，按 userId）
 *   doubao    doubao-proxy 自己写 doubao-auth-<slot>.json，这里只代理它的 /login/* 端点
 *   workbuddy workbuddy-api-proxy 写 .codebuddy/credentials/，这里用 admin cookie 调 /codebuddyFE/*
 *   ginka_free / 付费兜底   直接改 config.json（store.save 热加载）
 *
 * 所有函数返回 { ok:true, ... } 或 { ok:false, error }；抛错由 pool.mjs 的 safe() 统一兜成 ok:false。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { maskKey } from './http-util.mjs';

/** 原子写：tmp + rename（中途崩不会写坏原文件） */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function readArray(file) {
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

function readObject(file) {
  try {
    const one = JSON.parse(fs.readFileSync(file, 'utf8'));
    return one && typeof one === 'object' && !Array.isArray(one) ? one : null;
  } catch { return null; }
}

function maskPhone(p) {
  const s = String(p || '');
  if (!s) return '';
  if (s.includes('*')) return s;
  if (s.length < 7) return s.slice(0, 1) + '****';
  return s.slice(0, 3) + '****' + s.slice(-4);
}

const LOOMY_BASE_URL = 'https://loomyad.xunfei.cn/api/v1';

/**
 * @param {object} deps
 * @param {string} deps.dataDir          数据目录（credit-hub 根）
 * @param {() => object} deps.getCfg
 * @param {(draft: object) => void} deps.saveCfg
 * @param {() => void} [deps.onChanged]  写入账号后的副作用（accountPool.reset + ui.clearCache）
 * @param {Function} [deps.fetchImpl]
 * @param {() => number} [deps.now]
 * @param {object} [deps.minimaxAuth]    测试注入 { startMiniMaxLogin, pollMiniMaxLogin, fetchLoomyIdentity? }
 * @param {object} [deps.loomyAuth]      测试注入 { sendLoomySms, loginLoomyBySms, fetchLoomyIdentity }
 * @param {object} [deps.loomyWechat]    测试注入 { createLoomyWechatQr, exchangeLoomyWechat }
 */
export function createAccountAdd({
  dataDir,
  getCfg,
  saveCfg,
  onChanged = () => {},
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  minimaxAuth = null,
  loomyAuth = null,
  loomyWechat = null,
} = {}) {
  /** MiniMax 设备码会话：sessionId -> { deviceCode, verifier, expiresAt, intervalMs } */
  const minimaxSessions = new Map();
  let modCache = { minimax: minimaxAuth, loomy: loomyAuth, wechat: loomyWechat };
  async function mods(kind) {
    if (modCache[kind]) return modCache[kind];
    if (kind === 'minimax') modCache.minimax = await import('../minimax-auth.mjs');
    else if (kind === 'loomy') modCache.loomy = await import('../loomy-auth.mjs');
    else modCache.wechat = await import('../loomy-wechat.mjs');
    return modCache[kind];
  }

  function accountsFile(kind) {
    const cfg = getCfg();
    const rel = cfg.providers?.[kind]?.accountsFile || (kind === 'minimax' ? 'state/minimax-accounts.json' : 'state/loomy-accounts.json');
    return path.isAbsolute(rel) ? rel : path.join(dataDir, rel);
  }
  function statePath(name) { return path.join(dataDir, 'state', name); }

  /**
   * 改配置的事务化入口：深拷贝当前配置 → fn 改草稿（可抛错中止）→ saveCfg 落盘 → onChanged 副作用。
   * 所有改 config.json 的路径都走这里，避免 5 处各自 structuredClone + saveCfg + onChanged 写漏一步。
   */
  function updateConfig(fn) {
    const draft = structuredClone(getCfg());
    fn(draft);
    saveCfg(draft);
    onChanged();
    return draft;
  }

  function wbBase() {
    try { return new URL(getCfg().providers?.workbuddy?.baseUrl).origin; } catch { return 'http://127.0.0.1:3088'; }
  }
  function dbBase() {
    try { return new URL(getCfg().providers?.doubao?.baseUrl).origin; } catch { return 'http://127.0.0.1:8791'; }
  }
  function dbKey() { return getCfg().providers?.doubao?.apiKey || ''; }

  async function fetchJson(url, opts = {}) {
    const r = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs || 20000) });
    const text = await r.text().catch(() => '');
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch {}
    return { r, body, text };
  }

  // ---------------- 下游客户端（豆包 / WorkBuddy） ----------------
  async function dbGet(pathname) {
    const { r, body, text } = await fetchJson(dbBase() + pathname, { headers: { 'x-api-key': dbKey() } });
    if (!r.ok) throw new Error(body?.error || `doubao-proxy HTTP ${r.status} ${String(text || '').slice(0, 120)}`);
    return body || {};
  }
  async function dbPost(pathname) {
    const { r, body, text } = await fetchJson(dbBase() + pathname, { method: 'POST', headers: { 'x-api-key': dbKey() } });
    if (!r.ok) throw new Error(body?.error || `doubao-proxy HTTP ${r.status} ${String(text || '').slice(0, 120)}`);
    return body || {};
  }
  /** WorkBuddy 管理面板的 session cookie（免密模式下 POST /login 空提交即可） */
  async function wbCookie() {
    const { r, body } = await fetchJson(wbBase() + '/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'admin', encrypted_password: '' }),
    });
    const sc = r.headers?.get?.('set-cookie') || '';
    if (!sc) throw new Error(body?.error || 'WorkBuddy 管理面板未返回登录会话');
    return sc.split(';')[0];
  }
  async function wbAdmin(pathname, { method = 'GET', body } = {}) {
    const ck = await wbCookie();
    const headers = { cookie: ck };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const { r, body: j, text } = await fetchJson(wbBase() + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    if (!r.ok) throw new Error(j?.message || j?.error || `workbuddy HTTP ${r.status} ${String(text || '').slice(0, 120)}`);
    return j || {};
  }

  // ---------------- 账号文件合并写 ----------------
  function mergeInto(file, item, match) {
    const arr = readArray(file);
    const i = arr.findIndex((a) => a && typeof a === 'object' && match(a));
    if (i >= 0) arr[i] = { ...arr[i], ...item }; else arr.push(item);
    writeJsonAtomic(file, arr);
    return arr.length;
  }

  // ---------------- list ----------------
  function minimaxAccounts() {
    return readArray(accountsFile('minimax'))
      .filter((a) => a && (a.uid || a.name))
      .map((a) => ({ key: String(a.uid || a.name), uid: a.uid || '', name: a.name || '', email: a.email || '', expiresAt: a.expiresAt || null, savedAt: a.savedAt || null }));
  }

  function loomyAccounts() {
    let arr = readArray(accountsFile('loomy')).filter((a) => a && a.session);
    if (!arr.length) {
      for (const p of [statePath('loomy-account.json'), path.join(dataDir, 'loomy-account.json')]) {
        const one = readObject(p);
        if (one && one.session) { arr = [one]; break; }
      }
    }
    return arr.map((a) => ({
      key: String(a.userId || a.phone || ''),
      userId: a.userId || '',
      phone: maskPhone(a.phone),
      savedAt: a.savedAt || null,
    }));
  }

  async function workbuddyAccounts() {
    try {
      const j = await wbAdmin('/codebuddyFE/credentials');
      const list = Array.isArray(j.credentials) ? j.credentials : [];
      return list.map((c) => ({
        key: String(c.userId || c.email || c.index),
        index: c.index,
        userId: c.userId || '',
        email: c.email || '',
        name: c.name || c.email || c.userId || '',
        disabled: !!c.disabled,
      }));
    } catch (e) {
      return { _error: String(e?.message || e) };
    }
  }

  async function doubaoSlots() {
    try {
      const j = await dbGet('/admin/status');
      return (j.slots || []).map((s) => ({ slot: s.slot, loggedIn: !!s.loggedIn, source: s.source || '', models: s.models || 0, key: String(s.slot) }));
    } catch (e) {
      return { _error: String(e?.message || e) };
    }
  }

  async function doubaoCliAccounts() {
    try {
      const j = await dbGet('/admin/accounts');
      return Array.isArray(j.accounts) ? j.accounts : [];
    } catch {
      return [];
    }
  }

  function paidSlots() {
    const cfg = getCfg();
    return Object.entries(cfg.providers || {})
      .filter(([, pv]) => pv && pv.placeholder)
      .map(([name, pv]) => ({
        name,
        baseUrl: pv.baseUrl || '',
        model: pv.model || '',
        hasKey: !!pv.apiKey,
        keyMask: maskKey(pv.apiKey),
        note: pv.note || '',
      }));
  }

  async function list() {
    const cfg = getCfg();
    const [wb, db, dbCli] = await Promise.all([workbuddyAccounts(), doubaoSlots(), doubaoCliAccounts()]);
    return {
      ok: true,
      minimax: minimaxAccounts(),
      loomy: loomyAccounts(),
      workbuddy: Array.isArray(wb) ? wb : [],
      workbuddyError: Array.isArray(wb) ? '' : wb._error,
      doubao: Array.isArray(db) ? db : [],
      doubaoCli: Array.isArray(dbCli) ? dbCli : [],
      doubaoBase: dbBase(),
      doubaoError: Array.isArray(db) ? '' : db._error,
      ginka: { hasKey: !!cfg.providers?.ginka_free?.apiKey, keyMask: maskKey(cfg.providers?.ginka_free?.apiKey) },
      paid: paidSlots(),
    };
  }

  // ---------------- 移除 ----------------
  function removeFromFile(file, match) {
    const arr = readArray(file);
    const next = arr.filter((a) => !(a && typeof a === 'object' && match(a)));
    if (next.length === arr.length) return false;
    writeJsonAtomic(file, next);
    return true;
  }

  async function remove(body) {
    const provider = String(body.provider || '');
    const key = String(body.key ?? '');
    if (!provider || !key) return { ok: false, error: '缺少 provider 或 key' };
    if (provider === 'minimax') {
      const removed = removeFromFile(accountsFile('minimax'), (a) => String(a.uid || a.name || '') === key);
      if (!removed) return { ok: false, error: '未找到该 MiniMax 账号' };
      onChanged();
      return { ok: true, provider, key, removed: true };
    }
    if (provider === 'loomy') {
      const removed = removeFromFile(accountsFile('loomy'), (a) => String(a.userId || a.phone || '') === key || String(a.phone || '') === key);
      // 单号文件（微信扫码只写它）如果就是这个号，也一起清掉
      for (const p of [statePath('loomy-account.json'), path.join(dataDir, 'loomy-account.json')]) {
        const one = readObject(p);
        if (one && (String(one.userId || '') === key || String(one.phone || '') === key)) { try { fs.unlinkSync(p); } catch {} }
      }
      if (!removed) return { ok: false, error: '未找到该 Loomy 账号' };
      onChanged();
      return { ok: true, provider, key, removed: true };
    }
    if (provider === 'workbuddy') {
      const j = await wbAdmin('/codebuddyFE/credentials');
      const arr = Array.isArray(j.credentials) ? j.credentials : [];
      const hit = arr.find((c) => String(c.userId || '') === key || String(c.email || '') === key || String(c.filename || '').includes(key));
      if (!hit) return { ok: false, error: '未找到该 WorkBuddy 账号' };
      const r = await wbAdmin('/codebuddyFE/credentials/delete', { method: 'POST', body: { index: hit.index } });
      if (r.error) return { ok: false, error: r.error };
      onChanged();
      return { ok: true, provider, key, removed: true };
    }
    if (provider === 'doubao') {
      const slot = Math.max(1, Number(key) || 1);
      await dbPost(`/admin/logout?slot=${slot}`);
      onChanged();
      return { ok: true, provider, key, slot, removed: true };
    }
    if (provider === 'paid') {
      // 付费兜底槽：从 config 的 providers 删掉，并从所有 route 的 chain 里剔除
      const pv = getCfg().providers?.[key];
      if (!pv || !pv.placeholder) return { ok: false, error: `未找到付费兜底槽 ${key}` };
      updateConfig((draft) => {
        delete draft.providers[key];
        for (const route of Object.values(draft.routes || {})) {
          if (Array.isArray(route?.chain)) route.chain = route.chain.filter((e) => e.provider !== key);
        }
      });
      return { ok: true, provider, key, removed: true };
    }
    if (provider === 'ginka') {
      return ginkaClear();
    }
    return { ok: false, error: `不支持移除 ${provider} 的账号` };
  }

  // ---------------- GINKA free ----------------
  async function ginkaKey(body) {
    const apiKey = String(body.apiKey || '').trim();
    if (!apiKey) return { ok: false, error: 'apiKey 不能为空' };
    updateConfig((draft) => {
      if (draft.providers.ginka_free) draft.providers.ginka_free.apiKey = apiKey;
      else draft.providers.ginka_free = { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey };
    });
    return { ok: true, provider: 'ginka_free', keyMask: maskKey(apiKey) };
  }

  /** 清掉 GINKA free 的 key（置空后该源被跳过，不是删除 provider） */
  async function ginkaClear() {
    if (!getCfg().providers?.ginka_free) return { ok: false, error: '没有配置 ginka_free' };
    updateConfig((draft) => { draft.providers.ginka_free.apiKey = ''; });
    return { ok: true, provider: 'ginka_free', cleared: true };
  }

  // ---------------- 付费兜底槽 ----------------
  function nextPaidName(cfg) {
    for (let i = 1; i < 1000; i++) if (!cfg.providers?.[`apikey_${i}`]) return `apikey_${i}`;
    return `apikey_${Date.now()}`;
  }

  async function paidSave(body) {
    const named = String(body.provider || '').trim();
    if (named && !/^[A-Za-z0-9_-]{1,40}$/.test(named)) return { ok: false, error: 'provider 名字只能包含字母、数字、下划线和连字符' };
    const cfgNow = getCfg();
    const provider = named || nextPaidName(cfgNow);
    const existing = cfgNow.providers?.[provider];
    if (existing && !existing.placeholder) return { ok: false, error: `${provider} 已被非兜底 provider 占用，换一个名字` };
    const baseUrl = String(body.baseUrl ?? existing?.baseUrl ?? '').trim().replace(/\/+$/, '');
    const apiKey = String(body.apiKey ?? '').trim() || existing?.apiKey || '';
    const model = String(body.model ?? existing?.model ?? '').trim();
    if (!baseUrl) return { ok: false, error: 'baseUrl 不能为空' };
    if (!apiKey) return { ok: false, error: 'apiKey 不能为空' };
    if (!model) return { ok: false, error: 'model 不能为空' };
    if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'baseUrl 需要以 http:// 或 https:// 开头' };
    if (/\/v1\/messages\/?$/i.test(baseUrl)) return { ok: false, error: 'baseUrl 写前缀、不要带 /v1/messages' };

    const created = !existing;
    updateConfig((draft) => {
      if (!draft.providers) draft.providers = {};
      if (created) {
        draft.providers[provider] = {
          type: 'anthropic', baseUrl, apiKey, model, placeholder: true,
          note: '付费兜底（页面添加）：自己填 baseUrl + apiKey + model 三格即生效；apiKey 留空时该槽被跳过',
        };
        const routeName = draft.defaultRoute && draft.routes?.[draft.defaultRoute] ? draft.defaultRoute : 'pool-main';
        const route = draft.routes?.[routeName];
        if (route && Array.isArray(route.chain) && !route.chain.some((e) => e.provider === provider)) {
          route.chain.push({ provider });
        }
      } else {
        Object.assign(draft.providers[provider], { baseUrl, apiKey, model });
      }
    });
    return { ok: true, provider, keyMask: maskKey(apiKey), created };
  }

  // ---------------- MiniMax（设备码 OAuth） ----------------
  async function minimaxStart() {
    const m = await mods('minimax');
    const r = await m.startMiniMaxLogin();
    // 顺手清掉已过期的会话，避免 Map 无限增长
    for (const [id, s] of minimaxSessions) if (now() > s.expiresAt) minimaxSessions.delete(id);
    const sessionId = crypto.randomUUID();
    minimaxSessions.set(sessionId, { deviceCode: r.deviceCode, verifier: r.verifier, expiresAt: now() + r.expiresInMs, intervalMs: r.intervalMs });
    return { ok: true, sessionId, url: r.url, userCode: r.userCode || '', expiresIn: Math.round(r.expiresInMs / 1000) };
  }

  async function minimaxPoll(body) {
    const sessionId = String(body.sessionId || '');
    const s = minimaxSessions.get(sessionId);
    if (!s || now() > s.expiresAt) {
      minimaxSessions.delete(sessionId);
      return { ok: false, error: '授权已超时，请重新发起' };
    }
    const m = await mods('minimax');
    const r = await m.pollMiniMaxLogin({ deviceCode: s.deviceCode, verifier: s.verifier });
    if (r.status !== 'ok') return { ok: true, status: 'pending' };
    const t = r.tokens || {};
    const uid = String(t.uid || '');
    if (!uid) return { ok: false, error: 'MiniMax 未返回用户 id，无法入池' };
    const account = {
      uid, name: t.name || '', email: t.email || '',
      accessToken: t.accessToken, refreshToken: t.refreshToken || '',
      expiresAt: t.expiresAt, savedAt: new Date().toISOString(),
    };
    mergeInto(accountsFile('minimax'), account, (a) => String(a.uid || a.name || '') === uid);
    minimaxSessions.delete(sessionId);
    onChanged();
    return { ok: true, status: 'ok', account: { uid, name: account.name, email: account.email } };
  }

  // ---------------- Loomy（短信 / 微信扫码） ----------------
  async function loomySmsSend(body) {
    const phone = String(body.phone || '').trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) return { ok: false, error: '手机号格式不正确' };
    const m = await mods('loomy');
    const r = await m.sendLoomySms(phone);
    return { ok: true, msgid: r.msgid, phone };
  }

  async function loomySmsLogin(body) {
    const phone = String(body.phone || '').trim();
    const code = String(body.code || '').trim();
    const msgid = String(body.msgid || '').trim();
    if (!phone || !code || !msgid) return { ok: false, error: '手机号、验证码都要填（msgid 由「发送验证码」拿）' };
    const m = await mods('loomy');
    const r = await m.loginLoomyBySms({ phone, code, msgid });
    let userId = String(r.userid || '');
    let realPhone = phone;
    if (!userId && typeof m.fetchLoomyIdentity === 'function') {
      try { const id = await m.fetchLoomyIdentity(r.session); userId = String(id?.userid || ''); realPhone = id?.phone || phone; } catch {}
    }
    if (!userId) return { ok: false, error: 'Loomy 未返回用户 id，无法入池' };
    const account = { userId, session: r.session, baseUrl: LOOMY_BASE_URL, phone: realPhone, savedAt: new Date().toISOString() };
    mergeInto(accountsFile('loomy'), account, (a) => String(a.userId || '') === userId || (realPhone && String(a.phone || '') === realPhone));
    onChanged();
    return { ok: true, account: { userId, phone: maskPhone(realPhone) } };
  }

  async function loomyWechatStart() {
    const w = await mods('wechat');
    const r = await w.createLoomyWechatQr();
    return { ok: true, url: r.url, state: r.state, expiresIn: r.expiresIn };
  }

  async function loomyWechatComplete(body) {
    const callbackUrl = String(body.callbackUrl || '').trim();
    if (!callbackUrl) return { ok: false, error: '请粘贴微信登录完成后的浏览器地址' };
    const w = await mods('wechat');
    let r;
    // 回调地址填错 / 过期是常见用户输入问题：转成 ok:false 让页面直接展示原因
    try { r = await w.exchangeLoomyWechat(callbackUrl); }
    catch (e) { return { ok: false, error: String(e?.message || e) }; }
    const cred = r.credential || {};
    const userId = String(cred.userId || '');
    if (!userId || !cred.session) return { ok: false, error: '微信登录未返回有效凭据' };
    const account = { userId, session: cred.session, baseUrl: cred.baseUrl || LOOMY_BASE_URL, savedAt: new Date().toISOString() };
    mergeInto(accountsFile('loomy'), account, (a) => String(a.userId || '') === userId);
    onChanged();
    return { ok: true, account: { userId, phone: '' } };
  }

  // ---------------- 豆包（doubao-proxy 扫码） ----------------
  async function doubaoStart(body) {
    const slot = Math.max(1, Number(body.slot) || 1);
    const j = await dbGet(`/login/start?slot=${slot}`);
    if (!j.loginId || !j.qrDataUrl) return { ok: false, error: j.error || '豆包未返回二维码' };
    return { ok: true, slot: j.slot || slot, loginId: j.loginId, qrDataUrl: j.qrDataUrl, expiresAt: j.expiresAt || '', status: j.status || 'waiting_scan', message: j.message || '' };
  }

  async function doubaoPoll(body) {
    const slot = Math.max(1, Number(body.slot) || 1);
    const loginId = String(body.loginId || '');
    if (!loginId) return { ok: false, error: '缺少 loginId' };
    const j = await dbGet(`/login/poll?slot=${slot}&loginId=${encodeURIComponent(loginId)}`);
    const st = String(j.status || '');
    if (st === 'confirmed') { onChanged(); return { ok: true, status: 'ok', loggedIn: true, message: j.message || '登录成功' }; }
    if (st === 'verification_required') {
      const v = j.verification || {};
      return {
        ok: true, status: 'verification_required', loginId: j.loginId || loginId, mobile: v.mobile || '',
        smsAvailable: v.smsAvailable !== false, message: j.message || '需要短信二次验证',
      };
    }
    if (st === 'expired') return { ok: true, status: 'expired', message: j.message || '二维码已过期，请重新获取' };
    if (st === 'cancelled') return { ok: false, error: j.message || '已取消登录' };
    if (st === 'error') return { ok: false, error: j.message || '豆包登录失败' };
    return { ok: true, status: st || 'pending', message: j.message || '等待扫码…' };
  }

  async function doubaoSmsSend(body) {
    const loginId = String(body.loginId || '');
    if (!loginId) return { ok: false, error: '缺少 loginId' };
    const j = await dbPost(`/login/send-code?loginId=${encodeURIComponent(loginId)}`);
    if (j.ok === false) return { ok: false, error: j.error || '发送验证码失败' };
    return { ok: true, mobile: j.mobile || '', message: j.message || '验证码已发送' };
  }

  async function doubaoSmsVerify(body) {
    const loginId = String(body.loginId || '');
    const code = String(body.code || '').trim();
    if (!loginId || !code) return { ok: false, error: '缺少 loginId 或验证码' };
    const j = await dbPost(`/login/verify-code?loginId=${encodeURIComponent(loginId)}&code=${encodeURIComponent(code)}`);
    if (j.ok === false) return { ok: false, error: j.error || '验证码校验失败' };
    if (j.status === 'confirmed') { onChanged(); return { ok: true, status: 'ok', loggedIn: true, message: j.message || '登录成功' }; }
    return { ok: true, status: j.status || 'pending', message: j.message || '验证码已提交，等待确认' };
  }

  // ---------------- 豆包 CLI（ACP 路线 B 扫码） ----------------
  async function doubaoCliStart(body) {
    const slot = Math.max(1, Number(body.slot) || 1);
    const j = await dbGet(`/login/cli/start?slot=${slot}`);
    if (j.ok === false) return { ok: false, error: j.error || '启动 doubao CLI 登录失败' };
    if (j.loggedIn) { onChanged(); return { ok: true, slot: j.slot || slot, loggedIn: true, userId: j.userId || '', qrDataUrl: null, message: j.message || '已登录' }; }
    return { ok: true, slot: j.slot || slot, loggedIn: false, qrDataUrl: j.qrDataUrl || null, message: j.message || '请用豆包 App 扫码确认' };
  }

  async function doubaoCliStatus(body) {
    const slot = Math.max(1, Number(body.slot) || 1);
    const j = await dbGet(`/login/cli/status?slot=${slot}`);
    if (j.loggedIn) onChanged();
    return { ok: true, slot: j.slot || slot, loggedIn: !!j.loggedIn, userId: j.userId || '', running: !!j.running };
  }

  async function doubaoCliCancel(body) {
    const slot = Math.max(1, Number(body.slot) || 1);
    await dbGet(`/login/cli/cancel?slot=${slot}`);
    return { ok: true, slot };
  }

  // ---------------- WorkBuddy（CodeBuddy OAuth） ----------------
  async function workbuddyStart() {
    const j = await wbAdmin('/codebuddyFE/auth/start');
    if (!j.success || !j.auth_state) return { ok: false, error: j.message || 'WorkBuddy 授权启动失败' };
    return { ok: true, authState: j.auth_state, authUrl: j.verification_uri_complete || j.verification_uri || '', expiresIn: j.expires_in || 1800 };
  }

  async function workbuddyPoll(body) {
    const authState = String(body.authState || '');
    if (!authState) return { ok: false, error: '缺少 authState' };
    const j = await wbAdmin('/codebuddyFE/auth/poll', { method: 'POST', body: { auth_state: authState } });
    if (j.status === 'success') {
      if (j.saved === false) return { ok: false, error: '授权成功但凭证保存失败，请查看 workbuddy-api-proxy 日志' };
      onChanged();
      const u = j.user_info || {};
      return { ok: true, status: 'ok', account: { userId: String(u.user_id || ''), name: u.name || u.email || String(u.user_id || '') } };
    }
    if (j.status === 'pending') return { ok: true, status: 'pending', message: j.message || '等待授权…' };
    return { ok: false, error: j.message || 'WorkBuddy 授权失败' };
  }

  return {
    list, remove,
    ginkaKey, ginkaClear, paidSave,
    minimaxStart, minimaxPoll,
    loomySmsSend, loomySmsLogin, loomyWechatStart, loomyWechatComplete,
    doubaoStart, doubaoPoll, doubaoSmsSend, doubaoSmsVerify,
    doubaoCliStart, doubaoCliStatus, doubaoCliCancel,
    workbuddyStart, workbuddyPoll,
  };
}
/**
 * 豆包官方额度汇总（/alice/commerce/sale/subscription/quota/summary/，空则 overview 回退）
 * 与 checkin.mjs 子进程包装（超时/失败分类/并发复用）。纯 Node 内置模块，可注入 fetch/execImpl。
 */
import { execFile } from 'node:child_process';

export const QUOTA_SUMMARY_PATH = '/alice/commerce/sale/subscription/quota/summary/';
export const QUOTA_OVERVIEW_PATH = '/alice/commerce/sale/subscription/overview/';
export const QUOTA_TIMEOUT_MS = 20000;
// 默认 6 分钟：两槽最坏情况各 180s，再留余量；可用 doubao-config.json 的 checkinTimeoutMs 覆盖。
export const CHECKIN_TIMEOUT_MS = 360000;

export class QuotaError extends Error {
  constructor(message, { code = 'quota_upstream_error', status = 502 } = {}) {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
    this.status = status;
  }
}

function numberOrNull(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** 递归提取 quota/summary 响应里的独立额度窗口（不去相加 5h/7d/月窗口），按字段去重。 */
export function quotaWindows(payload) {
  const result = [];
  const seen = new Set();
  const walk = (value, group = '', feature = '', depth = 0) => {
    if (depth > 20 || value === null || value === undefined) return;
    if (Array.isArray(value)) {
      for (const child of value.slice(0, 1000)) walk(child, group, feature, depth + 1);
      return;
    }
    if (typeof value !== 'object') return;
    const g = String(value.feature_group_name || group).slice(0, 120);
    const f = String(value.feature_group || feature).slice(0, 160);
    const rows = Array.isArray(value.window_limits) ? value.window_limits : [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const total = numberOrNull(row.total_amount);
      const used = numberOrNull(row.used_amount);
      const kind = String(row.window_type || '');
      const end = numberOrNull(row.end_time);
      const key = JSON.stringify([g, f, kind, total, used, end]);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        name: g || '官方额度', feature: f, window_type: kind,
        total, used,
        remaining: total !== null && used !== null ? Math.max(0, total - used) : null,
        percent: numberOrNull(row.used_percent),
        end_time: end,
        unlimited: row.unlimited === true,
      });
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'window_limits') walk(child, g, f, depth + 1);
    }
  };
  walk(payload?.data ?? {}, '', '', 0);
  return result;
}

/** overview 回退：仅提取会员剩余积分余额（无法得出总量/已用）。 */
export function overviewWindows(payload) {
  // 兼容两种上游形状：data.quota_balance_overview.total_remaining_amount 与 data.total_remaining_amount
  const raw = payload?.data?.quota_balance_overview?.total_remaining_amount ?? payload?.data?.total_remaining_amount;
  const remaining = numberOrNull(typeof raw === 'string' ? raw.replace(/,/g, '') : raw);
  if (remaining === null) return [];
  return [{
    name: '会员积分余额', feature: 'membership', window_type: 'balance',
    total: null, used: null, remaining, percent: null, end_time: null, unlimited: false,
  }];
}

function cookieValue(cookie, name) {
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function metadataHeaders(cookie, base) {
  const csrf = cookieValue(cookie, 'passport_csrf_token') || cookieValue(cookie, 'passport_csrf_token_default');
  return {
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 DoubaoCli/2.42.1',
    origin: base, referer: base + '/chat/', 'agw-js-conv': 'str',
    cookie: String(cookie || ''),
    ...(csrf ? { 'x-tt-passport-csrf-token': csrf } : {}),
  };
}

function isAbortError(e) {
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR';
}

function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/** 在 signal 超时窗口内读取响应体；即使响应体实现不响应 signal，也会在 abort 时立即失败。 */
function readWithSignal(startRead, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const read = Promise.resolve().then(startRead);
  read.catch(() => {}); // abort 先胜出时避免读体后续失败成为未处理拒绝
  return Promise.race([read, aborted]).finally(() => { signal?.removeEventListener('abort', onAbort); });
}

async function postMetadata(url, body, { cookie, base, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
  try {
    let res;
    try {
      res = await fetchImpl(url, {
        method: 'POST', headers: metadataHeaders(cookie, base),
        body: JSON.stringify(body), redirect: 'manual', signal: controller.signal,
      });
    } catch (e) {
      if (isAbortError(e)) throw new QuotaError('官方额度接口请求超时', { code: 'quota_timeout', status: 504 });
      throw new QuotaError('连接官方额度接口失败', { code: 'quota_network_error', status: 502 });
    }
    const status = Number(res?.status || 0);
    if (status >= 300 && status < 400) throw new QuotaError('豆包官方额度接口要求重新登录', { code: 'quota_auth_required', status: 401 });
    if (status === 401 || status === 403) throw new QuotaError('豆包登录已失效，请重新登录', { code: 'quota_auth_required', status: 401 });
    if (!status || status >= 400) throw new QuotaError(`官方额度接口返回 HTTP ${status || 0}`, { code: 'quota_upstream_error', status: 502 });
    let text;
    try {
      text = await readWithSignal(() => res.text(), controller.signal);
    } catch (e) {
      if (isAbortError(e) || controller.signal.aborted) throw new QuotaError('官方额度接口读取超时', { code: 'quota_timeout', status: 504 });
      throw new QuotaError('官方额度接口返回了非 JSON 内容', { code: 'quota_invalid_response', status: 502 });
    }
    let payload;
    try { payload = JSON.parse(text); } catch { throw new QuotaError('官方额度接口返回了非 JSON 内容', { code: 'quota_invalid_response', status: 502 }); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new QuotaError('官方额度接口响应格式异常', { code: 'quota_invalid_response', status: 502 });
    const code = payload.code ?? payload.error_code ?? payload.status_code;
    if (code !== undefined && code !== null && String(code) !== '' && Number(code) !== 0) {
      throw new QuotaError('官方额度接口返回错误', { code: 'quota_upstream_error', status: 502 });
    }
    return payload;
  } finally { clearTimeout(timer); }
}

export async function fetchQuotaView({ cookie, baseUrl = 'https://www.doubao.com', query = '', fetchImpl = (...a) => fetch(...a), timeoutMs = QUOTA_TIMEOUT_MS, now = () => Date.now() } = {}) {
  if (!cookie) throw new QuotaError('豆包账号未登录', { code: 'not_logged_in', status: 401 });
  const base = String(baseUrl || 'https://www.doubao.com').replace(/\/+$/, '');
  const q = query ? (String(query).startsWith('?') ? String(query) : '?' + query) : '';
  const opts = { cookie, base, fetchImpl, timeoutMs };
  const summary = await postMetadata(base + QUOTA_SUMMARY_PATH + q, {}, opts);
  let windows = quotaWindows(summary);
  if (windows.length === 0) {
    const overview = await postMetadata(base + QUOTA_OVERVIEW_PATH + q, { product_line: 'membership' }, opts);
    windows = quotaWindows(overview);
    if (windows.length === 0) windows = overviewWindows(overview);
  }
  return { windows, source: 'official', updatedAt: now() };
}

export function createCheckinService({ execImpl = execFile, scriptPath, cwd, timeoutMs = CHECKIN_TIMEOUT_MS, now = () => Date.now() } = {}) {
  // 真实签到与 dry-run 互不复用：并发混用会拿错结果（干跑拿到真实签到结果，或反之）
  const inFlight = new Map();
  function runCheckin({ dryRun = false } = {}) {
    const key = dryRun === true ? 'dryRun' : 'real';
    if (inFlight.has(key)) return inFlight.get(key);
    const promise = new Promise((resolve) => {
      let settled = false;
      const done = (result) => { if (settled) return; settled = true; resolve(result); };
      const args = [scriptPath, ...(dryRun ? ['--dry-run'] : [])];
      // 把父进程的总超时预算传给 checkin.mjs，让子脚本按槽数缩放单槽超时，避免最后被整进程杀掉
      const env = { ...process.env, DOUBAO_CHECKIN_TIMEOUT_MS: String(timeoutMs) };
      try {
        execImpl(process.execPath, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, env }, (err, stdout, stderr) => {
          if (err) {
            if (err.killed === true || err.code === 'ETIMEDOUT' || err.signal === 'SIGTERM') {
              return done({ ok: false, slots: [], code: 'checkin_timeout', error: `签到执行超时（${Math.round(timeoutMs / 1000)}s）`, timedOut: true });
            }
            return done({ ok: false, slots: [], code: 'checkin_failed', error: String(err.message || err).slice(0, 200), stderr: String(stderr || '').slice(0, 300) });
          }
          const lines = String(stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          let parsed;
          try { parsed = JSON.parse(lines[lines.length - 1] || ''); }
          catch { return done({ ok: false, slots: [], code: 'checkin_invalid_output', error: '签到脚本输出无法解析为 JSON', stdout: String(stdout || '').slice(0, 500) }); }
          if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.slots)) {
            return done({ ok: false, slots: [], code: 'checkin_invalid_output', error: '签到脚本输出缺少 slots', stdout: String(stdout || '').slice(0, 500) });
          }
          const at = typeof parsed.at === 'string' ? parsed.at : new Date(now()).toISOString();
          return done({ ok: parsed.slots.length > 0 && parsed.slots.every((s) => s && s.ok === true), at, slots: parsed.slots });
        });
      } catch (e) { done({ ok: false, slots: [], code: 'checkin_failed', error: String(e?.message || e).slice(0, 200) }); }
    }).finally(() => { if (inFlight.get(key) === promise) inFlight.delete(key); });
    inFlight.set(key, promise);
    return promise;
  }
  return { runCheckin };
}

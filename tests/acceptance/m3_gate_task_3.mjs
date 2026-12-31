// Gate-Cmd: node --test tests/acceptance/m3_gate_task_3.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as quota from '../../doubao-proxy/quota.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m3-task3-key';

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') { const v = headers.get(name); return v === null ? undefined : v; }
  if (Array.isArray(headers)) {
    for (const pair of headers) if (String(pair[0]).toLowerCase() === name.toLowerCase()) return pair[1];
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name.toLowerCase()) return v;
  return undefined;
}

function resJson(obj, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    text: async () => JSON.stringify(obj),
    json: async () => obj,
  };
}

function abortError() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

function hangFetch(init) {
  return new Promise((_, reject) => {
    const err = abortError();
    const sig = init?.signal;
    if (sig?.aborted) return reject(err);
    sig?.addEventListener?.('abort', () => reject(err), { once: true });
    const t = setTimeout(() => reject(Object.assign(new Error('fake fetch hang'), { name: 'TimeoutError' })), 1500);
    t.unref?.();
  });
}

async function errOf(fn) {
  try { await fn(); return null; } catch (e) { return e; }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m3-task3-'));
  const port = await freePort();
  const cfgPath = path.join(dataDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${port}`, apiKey: API_KEY, slots: 1, chatTimeoutMs: 3000 }), 'utf8');
  let stderr = '';
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DOUBAO_PROXY_CONFIG: cfgPath, DOUBAO_PROXY_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (d) => { stderr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  for (;;) {
    if (proc.exitCode !== null) { fs.rmSync(dataDir, { recursive: true, force: true }); throw new Error(`server exited: ${stderr}`); }
    try { const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch {}
    if (Date.now() - t0 > 15000) { try { proc.kill(); } catch {}; fs.rmSync(dataDir, { recursive: true, force: true }); throw new Error(`health timeout: ${stderr}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dataDir,
    stop: async () => {
      if (proc.exitCode === null) {
        try { proc.kill(); } catch {}
        await new Promise((resolve) => { const t = setTimeout(resolve, 3000); t.unref?.(); proc.once('exit', () => { clearTimeout(t); resolve(); }); });
      }
      try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

async function req(url, { timeout = 8000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

test('task3: quota constants/QuotaError, quotaWindows traversal/dedupe and overviewWindows', () => {
  assert.equal(quota.QUOTA_SUMMARY_PATH, '/alice/commerce/sale/subscription/quota/summary/');
  assert.equal(quota.QUOTA_OVERVIEW_PATH, '/alice/commerce/sale/subscription/overview/');
  assert.equal(quota.QUOTA_TIMEOUT_MS, 20000);
  assert.equal(quota.CHECKIN_TIMEOUT_MS, 200000);
  const e = new quota.QuotaError('boom');
  assert.equal(e instanceof Error, true);
  assert.equal(e.name, 'QuotaError');
  assert.equal(e.message, 'boom');
  assert.equal(e.code, 'quota_upstream_error');
  assert.equal(e.status, 502);

  const rowA = { window_type: 'five_hour', total_amount: 100, used_amount: 20, used_percent: 20, end_time: 1700000000, unlimited: false };
  const payload = {
    data: {
      root: {
        feature_group_name: '会员额度', feature_group: 'membership',
        window_limits: [
          rowA,
          { window_type: 'weekly', total_amount: '50', used_amount: '60', used_percent: '120', end_time: '1700000001' },
          { window_type: 'bad', total_amount: -5, used_amount: 'x', used_percent: 'nope', end_time: null },
          'not-a-row',
        ],
        child: { feature_group_name: '嵌套组', feature_group: 'nested', window_limits: [{ window_type: 'monthly', total_amount: 1000, used_amount: 100 }] },
      },
      duplicate: { feature_group_name: '会员额度', feature_group: 'membership', window_limits: [rowA] },
    },
  };
  const windows = quota.quotaWindows(payload);
  assert.ok(Array.isArray(windows));
  assert.equal(windows.length, 4, `windows=${JSON.stringify(windows)}`);
  const byType = Object.fromEntries(windows.map((w) => [w.window_type, w]));
  assert.deepEqual(byType.five_hour, {
    name: '会员额度', feature: 'membership', window_type: 'five_hour', total: 100, used: 20, remaining: 80, percent: 20, end_time: 1700000000, unlimited: false,
  });
  assert.equal(byType.weekly.total, 50);
  assert.equal(byType.weekly.used, 60);
  assert.equal(byType.weekly.remaining, 0);
  assert.equal(byType.weekly.percent, 120);
  assert.equal(byType.weekly.end_time, 1700000001);
  assert.equal(byType.bad.total, null);
  assert.equal(byType.bad.used, null);
  assert.equal(byType.bad.remaining, null);
  assert.equal(byType.bad.percent, null);
  assert.equal(byType.bad.end_time, null);
  assert.equal(byType.bad.unlimited, false);
  assert.equal(byType.monthly.name, '嵌套组');
  assert.equal(byType.monthly.feature, 'nested');
  assert.equal(byType.monthly.total, 1000);
  assert.equal(byType.monthly.used, 100);
  assert.equal(byType.monthly.remaining, 900);
  assert.equal(byType.monthly.percent, null);
  assert.equal(byType.monthly.end_time, null);

  assert.deepEqual(quota.overviewWindows({ data: { total_remaining_amount: 123 } }), [{
    name: '会员积分余额', feature: 'membership', window_type: 'balance', total: null, used: null, remaining: 123, percent: null, end_time: null, unlimited: false,
  }]);
  for (const bad of [{ data: {} }, { data: { total_remaining_amount: -1 } }, { data: { total_remaining_amount: 'abc' } }]) {
    assert.deepEqual(quota.overviewWindows(bad), []);
  }
});

test('task3: fetchQuotaView summary/overview fallback, headers and error classification', async () => {
  const calls = [];
  const summaryOk = {
    data: {
      feature_group_name: '会员额度', feature_group: 'membership',
      window_limits: [{ window_type: 'five_hour', total_amount: 100, used_amount: 10, used_percent: 10, end_time: 1700000000 }],
    },
  };
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body, redirect: init.redirect });
    return resJson(summaryOk, 200);
  };
  const view = await quota.fetchQuotaView({
    cookie: 'sessionid=S; passport_csrf_token=CSRF123',
    baseUrl: 'https://api.doubao.test',
    query: 'aid=1072024&device_id=1',
    fetchImpl,
    now: () => 1700000000000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].redirect, 'manual');
  assert.ok(calls[0].url.startsWith('https://api.doubao.test/alice/commerce/sale/subscription/quota/summary/'), calls[0].url);
  assert.ok(calls[0].url.includes('aid=1072024'), calls[0].url);
  assert.equal(calls[0].body, '{}');
  assert.match(String(getHeader(calls[0].headers, 'cookie')), /sessionid=S/);
  assert.equal(getHeader(calls[0].headers, 'content-type'), 'application/json');
  assert.equal(getHeader(calls[0].headers, 'agw-js-conv'), 'str');
  assert.ok(String(getHeader(calls[0].headers, 'origin')).includes('api.doubao.test'));
  assert.ok(String(getHeader(calls[0].headers, 'referer')).includes('api.doubao.test'));
  const csrfKey = Object.keys(calls[0].headers || {}).find((k) => /csrf/i.test(k));
  if (csrfKey) assert.equal(getHeader(calls[0].headers, csrfKey), 'CSRF123');
  assert.equal(view.source, 'official');
  assert.ok(view.updatedAt !== undefined && view.updatedAt !== null);
  assert.equal(view.windows.length, 1);
  assert.equal(view.windows[0].remaining, 90);

  // summary 无窗口 → POST overview 回退
  const calls2 = [];
  const fetchImpl2 = async (url, init = {}) => {
    calls2.push({ url: String(url), body: init.body });
    if (String(url).includes('/quota/summary/')) return resJson({ data: {} }, 200);
    return resJson({ data: { total_remaining_amount: 321 } }, 200);
  };
  const view2 = await quota.fetchQuotaView({ cookie: 'sessionid=S', baseUrl: 'https://api.doubao.test', fetchImpl: fetchImpl2 });
  assert.equal(calls2.length, 2);
  assert.ok(calls2[1].url.startsWith('https://api.doubao.test/alice/commerce/sale/subscription/overview/'));
  assert.deepEqual(JSON.parse(calls2[1].body), { product_line: 'membership' });
  assert.equal(view2.windows.length, 1);
  assert.equal(view2.windows[0].window_type, 'balance');
  assert.equal(view2.windows[0].remaining, 321);

  const baseArgs = { cookie: 'sessionid=S', baseUrl: 'https://api.doubao.test' };
  let fetchCalled = false;
  let e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, cookie: '', fetchImpl: async () => { fetchCalled = true; return resJson({}, 200); } }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'not_logged_in', `no cookie -> ${e?.code}`);
  assert.equal(fetchCalled, false);

  for (const st of [401, 403]) {
    e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, fetchImpl: async () => resJson({}, st) }));
    assert.ok(e instanceof quota.QuotaError && e.code === 'quota_auth_required', `status ${st} -> ${e?.code}`);
  }
  e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, fetchImpl: async () => resJson({}, 302) }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'quota_auth_required', `redirect -> ${e?.code}`);

  e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, timeoutMs: 25, fetchImpl: async (url, init) => hangFetch(init) }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'quota_timeout', `timeout -> ${e?.code}`);

  e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, fetchImpl: async () => { throw new TypeError('fetch failed'); } }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'quota_network_error', `network -> ${e?.code}`);

  e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); }, text: async () => 'not-json' }) }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'quota_invalid_response', `invalid json -> ${e?.code}`);

  e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, fetchImpl: async () => resJson({}, 500) }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'quota_upstream_error', `http 500 -> ${e?.code}`);

  e = await errOf(() => quota.fetchQuotaView({ ...baseArgs, fetchImpl: async () => resJson({ code: 1234, data: { window_limits: [{ window_type: 'x' }] } }, 200) }));
  assert.ok(e instanceof quota.QuotaError && e.code === 'quota_upstream_error', `body code != 0 -> ${e?.code}`);
});

function makeExec(handler) {
  const calls = [];
  const fn = (cmd, args, opts, cb) => {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const rec = { cmd, args: Array.isArray(args) ? args : [], opts };
    calls.push(rec);
    const out = handler(rec, calls.length) || {};
    if (typeof cb === 'function') {
      setImmediate(() => cb(out.err || null, out.stdout ?? '', out.stderr ?? ''));
      return undefined;
    }
    return new Promise((resolve, reject) => {
      setImmediate(() => (out.err ? reject(out.err) : resolve({ stdout: out.stdout ?? '', stderr: out.stderr ?? '' })));
    });
  };
  fn.calls = calls;
  return fn;
}

test('task3: createCheckinService dry-run args, concurrency reuse, timeout/failed/invalid_output classification', async () => {
  const scriptPath = path.join(REPO, 'doubao-proxy', 'checkin.mjs');
  const cwd = REPO;
  const okOut = JSON.stringify({ at: '2026-01-02T03:04:05.000Z', slots: [{ slot: 1, ok: true, state: 'already' }, { slot: 2, ok: true, state: 'signed' }] });

  const exec = makeExec(() => ({ stdout: `log line\n${okOut}\n`, stderr: '' }));
  const svc = quota.createCheckinService({ execImpl: exec, scriptPath, cwd, timeoutMs: 1234 });
  const res = await svc.runCheckin();
  assert.equal(res.ok, true);
  assert.equal(res.at, '2026-01-02T03:04:05.000Z');
  assert.equal(res.slots.length, 2);
  assert.equal(res.slots[0].slot, 1);
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].cmd, process.execPath);
  assert.deepEqual(exec.calls[0].args, [scriptPath]);
  assert.equal(exec.calls[0].opts.cwd, cwd);
  assert.equal(exec.calls[0].opts.timeout, 1234);
  assert.equal(exec.calls[0].opts.windowsHide, true);
  assert.equal(exec.calls[0].opts.maxBuffer, 1048576);

  await svc.runCheckin({ dryRun: true });
  assert.deepEqual(exec.calls[1].args, [scriptPath, '--dry-run']);

  await svc.runCheckin({ dryRun: false });
  assert.deepEqual(exec.calls[2].args, [scriptPath]);

  // 默认超时 200000，并发调用复用同一 in-flight
  const execConc = makeExec(() => ({ stdout: okOut, stderr: '' }));
  const svcConc = quota.createCheckinService({ execImpl: execConc, scriptPath, cwd });
  const p1 = svcConc.runCheckin();
  const p2 = svcConc.runCheckin();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(execConc.calls.length, 1, 'concurrent runCheckin reuses single spawn');
  assert.equal(execConc.calls[0].opts.timeout, quota.CHECKIN_TIMEOUT_MS);
  assert.deepEqual(r1, r2);

  // 部分槽失败 → ok false
  const execPartial = makeExec(() => ({ stdout: JSON.stringify({ at: '2026-01-02T03:04:05.000Z', slots: [{ slot: 1, ok: false, state: 'no_login' }] }), stderr: '' }));
  const svcPartial = quota.createCheckinService({ execImpl: execPartial, scriptPath, cwd });
  const rp = await svcPartial.runCheckin();
  assert.equal(rp.ok, false);
  assert.equal(rp.slots.length, 1);

  // 超时
  const timeoutErr = Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' });
  const execTimeout = makeExec(() => ({ err: timeoutErr }));
  const svcTimeout = quota.createCheckinService({ execImpl: execTimeout, scriptPath, cwd });
  const rt = await svcTimeout.runCheckin();
  assert.equal(rt.ok, false);
  assert.equal(rt.code, 'checkin_timeout');
  assert.equal(rt.timedOut, true);
  assert.deepEqual(rt.slots, []);

  // 子进程失败
  const procErr = Object.assign(new Error('spawn boom'), { code: 1 });
  const execFail = makeExec(() => ({ err: procErr, stderr: 'fatal stderr' }));
  const svcFail = quota.createCheckinService({ execImpl: execFail, scriptPath, cwd });
  const rf = await svcFail.runCheckin();
  assert.equal(rf.ok, false);
  assert.equal(rf.code, 'checkin_failed');
  assert.ok(rf.error);
  assert.deepEqual(rf.slots, []);

  // 输出无法解析 / 缺 slots
  for (const badOut of ['not json at all', JSON.stringify({ at: 'x' }), JSON.stringify({ at: 'x', slots: 'nope' })]) {
    const execBad = makeExec(() => ({ stdout: badOut, stderr: '' }));
    const svcBad = quota.createCheckinService({ execImpl: execBad, scriptPath, cwd });
    const rb = await svcBad.runCheckin();
    assert.equal(rb.ok, false);
    assert.equal(rb.code, 'checkin_invalid_output', `stdout=${badOut}`);
    assert.deepEqual(rb.slots, []);
  }
});

test('task3 seam: isolated server /admin/quota, /admin/checkin and /admin/benefits auth and isolation', async () => {
  const srv = await startServer();
  try {
    const keyHeaders = { 'x-api-key': API_KEY };

    // /admin/quota
    const q401 = await req(`${srv.base}/admin/quota`);
    assert.equal(q401.status, 401);
    const qWrong = await req(`${srv.base}/admin/quota`, { headers: { 'x-api-key': 'wrong' } });
    assert.equal(qWrong.status, 401);
    const qBadSlot = await req(`${srv.base}/admin/quota?slot=99`, { headers: keyHeaders });
    assert.equal(qBadSlot.status, 400);
    assert.equal(qBadSlot.json?.error, 'invalid slot');
    const qOk = await req(`${srv.base}/admin/quota`, { headers: keyHeaders });
    assert.equal(qOk.status, 200);
    assert.ok(qOk.json && qOk.json.generatedAt);
    assert.ok(Array.isArray(qOk.json.slots));
    assert.equal(qOk.json.slots.length, 1);
    const qs = qOk.json.slots[0];
    assert.equal(qs.slot, 1);
    assert.equal(qs.loggedIn, false);
    assert.equal(qs.ok, false);
    assert.deepEqual(qs.windows, []);
    assert.equal(qs.code, 'not_logged_in');
    assert.equal(typeof qs.error, 'string');
    assert.ok(qs.error.length > 0);

    // /admin/checkin
    const c401 = await req(`${srv.base}/admin/checkin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(c401.status, 401);
    const cBadJson = await req(`${srv.base}/admin/checkin`, { method: 'POST', headers: { 'content-type': 'application/json', ...keyHeaders }, body: '{bad' });
    assert.equal(cBadJson.status, 400);
    assert.equal(cBadJson.json?.ok, false);
    assert.equal(cBadJson.json?.code, 'invalid_json');
    assert.equal(cBadJson.json?.error, 'invalid json');
    const cOk = await req(`${srv.base}/admin/checkin`, { method: 'POST', headers: { 'content-type': 'application/json', ...keyHeaders }, body: '{}' });
    assert.equal(cOk.status, 200);
    assert.equal(cOk.json?.ok, false);
    assert.ok(Array.isArray(cOk.json?.slots));
    assert.equal(cOk.json.slots.length, 1);
    assert.equal(cOk.json.slots[0].slot, 1);
    assert.equal(cOk.json.slots[0].ok, false);
    assert.equal(cOk.json.slots[0].state, 'no_login');

    // /admin/benefits 默认 404（无 key 401）
    const b401 = await req(`${srv.base}/admin/benefits`);
    assert.equal(b401.status, 401);
    const b404 = await req(`${srv.base}/admin/benefits`, { headers: keyHeaders });
    assert.equal(b404.status, 404);
    assert.deepEqual(b404.json, { error: 'not found' });
  } finally {
    await srv.stop();
  }
});

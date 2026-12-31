import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  quotaWindows, overviewWindows, fetchQuotaView, createCheckinService,
  QuotaError, QUOTA_SUMMARY_PATH, QUOTA_OVERVIEW_PATH,
} from '../doubao-proxy/quota.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CHECKIN = path.join(__dirname, '..', 'doubao-proxy', 'checkin.mjs');

function jsonRes(status, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return { status, ok: status >= 200 && status < 300, headers: { get: () => 'application/json' }, text: async () => body };
}

test('quota: quotaWindows 提取窗口并去重，overviewWindows 回退余额', () => {
  const payload = {
    code: 0,
    data: {
      feature_groups: [
        { feature_group_name: '编程', feature_group: 'code', window_limits: [
          { window_type: '5h', total_amount: '100', used_amount: 30, used_percent: 30, end_time: 1700000000 },
          { window_type: '5h', total_amount: '100', used_amount: '30', used_percent: 30, end_time: 1700000000 },
          { window_type: '7d', total_amount: 500, used_amount: 100, unlimited: false },
        ] },
        { feature_group_name: '未知', feature_group: 'x', window_limits: [{ window_type: 'm', total_amount: 'bad', used_amount: null, unlimited: true }] },
      ],
    },
  };
  const win = quotaWindows(payload);
  assert.equal(win.length, 3);
  const w5 = win.find((w) => w.window_type === '5h');
  assert.equal(w5.name, '编程');
  assert.equal(w5.total, 100);
  assert.equal(w5.used, 30);
  assert.equal(w5.remaining, 70);
  assert.equal(w5.percent, 30);
  assert.equal(w5.end_time, 1700000000);
  assert.equal(w5.unlimited, false);
  const wm = win.find((w) => w.window_type === 'm');
  assert.equal(wm.total, null);
  assert.equal(wm.used, null);
  assert.equal(wm.remaining, null);
  assert.equal(wm.unlimited, true);
  assert.deepEqual(quotaWindows({ data: {} }), []);
  assert.deepEqual(overviewWindows({ data: { quota_balance_overview: { total_remaining_amount: '1,234' } } }), [
    { name: '会员积分余额', feature: 'membership', window_type: 'balance', total: null, used: null, remaining: 1234, percent: null, end_time: null, unlimited: false },
  ]);
  assert.deepEqual(overviewWindows({ data: {} }), []);
});

test('quota: fetchQuotaView 请求路径/头/体正确，summary 空窗口时 overview 回退', async () => {
  const calls = [];
  let n = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    n += 1;
    if (String(url).includes(QUOTA_SUMMARY_PATH)) return jsonRes(200, { code: 0, data: {} });
    return jsonRes(200, { code: 0, data: { quota_balance_overview: { total_remaining_amount: 88 } } });
  };
  const view = await fetchQuotaView({
    cookie: 'sessionid=s; passport_csrf_token=csrf', baseUrl: 'https://www.doubao.com',
    query: 'aid=1072024', fetchImpl, now: () => 12345,
  });
  assert.equal(view.source, 'official');
  assert.equal(view.updatedAt, 12345);
  assert.equal(view.windows[0].remaining, 88);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.startsWith('https://www.doubao.com' + QUOTA_SUMMARY_PATH + '?aid=1072024'));
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.body, '{}');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers.cookie, 'sessionid=s; passport_csrf_token=csrf');
  assert.equal(calls[0].init.headers['x-tt-passport-csrf-token'], 'csrf');
  assert.equal(calls[0].init.headers.origin, 'https://www.doubao.com');
  assert.ok(calls[1].url.startsWith('https://www.doubao.com' + QUOTA_OVERVIEW_PATH));
  assert.equal(calls[1].init.body, JSON.stringify({ product_line: 'membership' }));
});

test('quota: 错误分类（未登录/登录失效/超时/网络/非JSON/上游错误/无 cookie）', async () => {
  const expectCode = (p, code) => assert.rejects(p, (e) => {
    assert.ok(e instanceof QuotaError);
    assert.equal(e.code, code);
    assert.equal(typeof e.status, 'number');
    return true;
  });
  await expectCode(fetchQuotaView({ cookie: '', fetchImpl: async () => jsonRes(200, {}) }), 'not_logged_in');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => jsonRes(401, {}) }), 'quota_auth_required');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => jsonRes(302, {}) }), 'quota_auth_required');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => jsonRes(500, {}) }), 'quota_upstream_error');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => jsonRes(200, 'not json') }), 'quota_invalid_response');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => jsonRes(200, { code: 710022004, msg: 'x' }) }), 'quota_upstream_error');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => { const e = new Error('net'); throw e; } }), 'quota_network_error');
  await expectCode(fetchQuotaView({ cookie: 'sessionid=x', fetchImpl: async () => { const e = new Error('abort'); e.name = 'AbortError'; throw e; } }), 'quota_timeout');
});

test('quota: createCheckinService 解析输出、dryRun 参数、并发复用、超时/失败/坏输出分类', async () => {
  const calls = [];
  const okExec = (err, cb, stdout, stderr = '') => (cmd, args, opts, callback) => {
    calls.push({ cmd, args, opts });
    callback(err, stdout, stderr);
  };
  const svc = createCheckinService({
    scriptPath: 'C:/x/checkin.mjs', cwd: 'C:/x', timeoutMs: 5000, now: () => 1000,
    execImpl: okExec(null, null, JSON.stringify({ at: '2026-12-31T00:00:00Z', slots: [{ slot: 1, ok: true, state: 'signed' }, { slot: 2, ok: true, state: 'already' }] }) + '\n'),
  });
  const r = await svc.runCheckin({ dryRun: true });
  assert.equal(r.ok, true);
  assert.equal(r.at, '2026-12-31T00:00:00Z');
  assert.equal(r.slots.length, 2);
  assert.equal(calls[0].cmd, process.execPath);
  assert.deepEqual(calls[0].args, ['C:/x/checkin.mjs', '--dry-run']);
  assert.equal(calls[0].opts.timeout, 5000);
  assert.equal(calls[0].opts.cwd, 'C:/x');

  // 并发调用复用同一个 in-flight
  let release;
  let execCount = 0;
  const slow = createCheckinService({
    scriptPath: 's.mjs', cwd: '.', timeoutMs: 1000,
    execImpl: (cmd, args, opts, cb) => { execCount += 1; release = () => cb(null, JSON.stringify({ slots: [{ slot: 1, ok: true, state: 'signed' }] }), ''); },
  });
  const p1 = slow.runCheckin();
  const p2 = slow.runCheckin();
  assert.equal(execCount, 1);
  release();
  const [a, b] = await Promise.all([p1, p2]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  const p3 = slow.runCheckin();
  release();
  await p3;
  assert.equal(execCount, 2, '完成后 in-flight 清空，可再次执行');

  const timeoutSvc = createCheckinService({
    scriptPath: 's.mjs', cwd: '.', timeoutMs: 1000,
    execImpl: (cmd, args, opts, cb) => { const e = new Error('timeout'); e.killed = true; e.code = 'ETIMEDOUT'; cb(e, '', ''); },
  });
  const rt = await timeoutSvc.runCheckin();
  assert.equal(rt.code, 'checkin_timeout');
  assert.equal(rt.timedOut, true);
  assert.equal(rt.ok, false);

  const failSvc = createCheckinService({
    scriptPath: 's.mjs', cwd: '.', timeoutMs: 1000,
    execImpl: (cmd, args, opts, cb) => cb(new Error('spawn failed'), '', 'boom'),
  });
  assert.equal((await failSvc.runCheckin()).code, 'checkin_failed');

  const badSvc = createCheckinService({
    scriptPath: 's.mjs', cwd: '.', timeoutMs: 1000,
    execImpl: (cmd, args, opts, cb) => cb(null, 'not-json\n', ''),
  });
  assert.equal((await badSvc.runCheckin()).code, 'checkin_invalid_output');

  const partial = createCheckinService({
    scriptPath: 's.mjs', cwd: '.', timeoutMs: 1000,
    execImpl: (cmd, args, opts, cb) => cb(null, JSON.stringify({ at: 't', slots: [{ slot: 1, ok: true }, { slot: 2, ok: false, state: 'no_login' }] }), ''),
  });
  const rp = await partial.runCheckin();
  assert.equal(rp.ok, false);
  assert.equal(rp.slots[1].state, 'no_login');
});

test('checkin.mjs: DOUBAO_PROXY_DATA/DOUBAO_PROXY_CONFIG 隔离下不读宿主登录态，未登录槽输出 no_login', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-checkin-iso-'));
  try {
    const cfgPath = path.join(dir, 'doubao-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ listen: '127.0.0.1:18999', apiKey: 'k', slots: 2 }), 'utf8');
    const out = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CHECKIN, '--dry-run'], {
        env: { ...process.env, DOUBAO_PROXY_DATA: dir, DOUBAO_PROXY_CONFIG: cfgPath },
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (d) => { stdout += String(d); });
      child.stderr.on('data', (d) => { stderr += String(d); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(out.code, 0, out.stderr);
    const line = out.stdout.trim().split(/\r?\n/).pop();
    const parsed = JSON.parse(line);
    assert.equal(parsed.slots.length, 2);
    for (const s of parsed.slots) assert.equal(s.state, 'no_login');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

async function settleWithin(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise.then((value) => ({ state: 'fulfilled', value }), (error) => ({ state: 'rejected', error })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ state: 'pending' }), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

test('quota: fetchQuotaView 响应体挂起受 timeoutMs 约束返回 quota_timeout/504，非超时读体失败保持 quota_invalid_response', async () => {
  const hanging = await settleWithin(fetchQuotaView({
    cookie: 'sessionid=x', timeoutMs: 30,
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => 'application/json' },
      text: () => new Promise(() => {}),
    }),
  }), 1000);
  assert.notEqual(hanging.state, 'pending', '响应体挂起必须受 timeoutMs 约束');
  assert.equal(hanging.state, 'rejected');
  assert.ok(hanging.error instanceof QuotaError);
  assert.equal(hanging.error.code, 'quota_timeout');
  assert.equal(hanging.error.status, 504);

  await assert.rejects(fetchQuotaView({
    cookie: 'sessionid=x',
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => 'application/json' },
      text: async () => { throw new TypeError('terminated'); },
    }),
  }), (e) => {
    assert.ok(e instanceof QuotaError);
    assert.equal(e.code, 'quota_invalid_response');
    assert.equal(e.status, 502);
    return true;
  });
});


test('quota: createCheckinService dryRun 与真实签到并发互不复用 in-flight，并向子进程传总超时预算', async () => {
  const argsSeen = [];
  const optsSeen = [];
  const releases = [];
  const svc = createCheckinService({
    scriptPath: 's.mjs', cwd: '.', timeoutMs: 1000,
    execImpl: (cmd, args, opts, cb) => {
      argsSeen.push(args);
      optsSeen.push(opts);
      releases.push(() => cb(null, JSON.stringify({ slots: [{ slot: 1, ok: true, state: args.includes('--dry-run') ? 'pending' : 'signed' }] }), ''));
    },
  });
  const pReal = svc.runCheckin();
  const pDry = svc.runCheckin({ dryRun: true });
  const pDry2 = svc.runCheckin({ dryRun: true });
  assert.equal(argsSeen.length, 2, 'real and dry-run must spawn separately');
  assert.equal(argsSeen[0].includes('--dry-run'), false);
  assert.equal(argsSeen[1].includes('--dry-run'), true);
  assert.equal(pDry, pDry2, 'same dryRun mode still reuses in-flight');
  assert.equal(optsSeen[0].env.DOUBAO_CHECKIN_TIMEOUT_MS, '1000');
  releases[1]();
  releases[0]();
  const [rReal, rDry, rDry2] = await Promise.all([pReal, pDry, pDry2]);
  assert.equal(rReal.slots[0].state, 'signed');
  assert.equal(rDry.slots[0].state, 'pending');
  assert.equal(rDry2, rDry);
});

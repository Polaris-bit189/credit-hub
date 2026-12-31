import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAccountAdd } from '../lib/account-add.mjs';

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-acc-'));
  fs.mkdirSync(path.join(d, 'state'), { recursive: true });
  return d;
}

function baseCfg() {
  return {
    listen: '127.0.0.1:8799', poolApiKey: 'k', defaultRoute: 'pool-main',
    providers: {
      ginka_free: { type: 'anthropic', baseUrl: 'https://api.ginka.cloud', apiKey: 'sk-ginka-123456789' },
      workbuddy: { type: 'anthropic', baseUrl: 'http://127.0.0.1:3088/codebuddy/anthropic', apiKey: 'wb-key' },
      doubao: { type: 'anthropic', baseUrl: 'http://127.0.0.1:8791', apiKey: 'db-key' },
      loomy: { type: 'openai', baseUrl: 'https://loomyad.xunfei.cn/api/v1', accountsKind: 'loomy', accountsFile: 'state/loomy-accounts.json' },
      minimax: { type: 'anthropic', baseUrl: 'https://agent.minimax.cn/mavis/api/v1/llm', accountsKind: 'minimax', accountsFile: 'state/minimax-accounts.json' },
      apikey_1: { type: 'anthropic', baseUrl: 'http://127.0.0.1:18318', apiKey: 'sk-old-key-0001', model: 'm1', placeholder: true },
    },
    routes: { 'pool-main': { chain: [{ provider: 'ginka_free' }, { provider: 'apikey_1' }] } },
  };
}

function makeAdd({ fetchImpl, minimaxAuth, loomyAuth, loomyWechat } = {}) {
  const dir = tmpDir();
  const state = { cfg: baseCfg(), dir, saves: 0, changes: 0 };
  const add = createAccountAdd({
    dataDir: dir,
    getCfg: () => state.cfg,
    saveCfg: (draft) => { state.cfg = draft; state.saves++; },
    onChanged: () => { state.changes++; },
    fetchImpl: fetchImpl || (async () => { throw new Error('no network in test'); }),
    minimaxAuth, loomyAuth, loomyWechat,
  });
  return { add, state, dir };
}

function fakeResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

test('list(): 读账号文件 + 掩码 key，下游挂掉时给出 error 字段', async () => {
  const { add, dir } = makeAdd();
  fs.writeFileSync(path.join(dir, 'state/minimax-accounts.json'), JSON.stringify([
    { uid: 'u1', name: '甲', email: 'a@x', accessToken: 't', expiresAt: '2030-01-01T00:00:00Z', savedAt: 's' },
  ]));
  fs.writeFileSync(path.join(dir, 'state/loomy-accounts.json'), JSON.stringify([
    { userId: 'L1', session: 'sess', phone: '13800138000', savedAt: 's' },
  ]));
  const r = await add.list();
  assert.equal(r.ok, true);
  assert.equal(r.minimax.length, 1);
  assert.equal(r.minimax[0].key, 'u1');
  assert.equal(r.loomy.length, 1);
  assert.equal(r.loomy[0].phone, '138****8000'); // 手机号脱敏
  assert.match(r.ginka.keyMask, /^sk-g/);
  assert.equal(r.paid.length, 1);
  assert.ok(r.workbuddyError);
  assert.ok(r.doubaoError);
});

test('ginkaKey: 写入 providers.ginka_free.apiKey；空值拒绝', async () => {
  const { add, state } = makeAdd();
  assert.equal((await add.ginkaKey({ apiKey: '   ' })).ok, false);
  const r = await add.ginkaKey({ apiKey: 'sk-new-abcdefgh' });
  assert.equal(r.ok, true);
  assert.equal(state.cfg.providers.ginka_free.apiKey, 'sk-new-abcdefgh');
  assert.equal(r.keyMask, 'sk-n····efgh');
  assert.ok(state.changes > 0);
});

test('paidSave: 新建槽位自动命名并接到链路末尾；已存在的槽只改传入字段', async () => {
  const { add, state } = makeAdd();
  const created = await add.paidSave({ provider: '', baseUrl: 'https://api.deepseek.com/anthropic/', apiKey: 'sk-deep-12345678', model: 'deepseek-chat' });
  assert.equal(created.ok, true);
  assert.equal(created.created, true);
  assert.equal(created.provider, 'apikey_2');
  assert.equal(state.cfg.providers.apikey_2.placeholder, true);
  assert.equal(state.cfg.providers.apikey_2.baseUrl, 'https://api.deepseek.com/anthropic');
  assert.deepEqual(state.cfg.routes['pool-main'].chain.at(-1), { provider: 'apikey_2' });

  const updated = await add.paidSave({ provider: 'apikey_1', baseUrl: 'http://127.0.0.1:18318', apiKey: '', model: 'm2' });
  assert.equal(updated.ok, true);
  assert.equal(updated.created, false);
  assert.equal(state.cfg.providers.apikey_1.apiKey, 'sk-old-key-0001'); // 留空不改原 key
  assert.equal(state.cfg.providers.apikey_1.model, 'm2');
});

test('paidSave: 拒绝非法名字、带 /v1/messages 的 baseUrl、占用非兜底 provider', async () => {
  const { add } = makeAdd();
  assert.equal((await add.paidSave({ provider: 'bad name', baseUrl: 'https://x.y', apiKey: 'k', model: 'm' })).ok, false);
  assert.equal((await add.paidSave({ provider: 'apikey_3', baseUrl: 'https://x.y/v1/messages', apiKey: 'k', model: 'm' })).ok, false);
  assert.equal((await add.paidSave({ provider: 'loomy', baseUrl: 'https://x.y', apiKey: 'k', model: 'm' })).ok, false);
});

test('MiniMax 设备码：start 返回链接，poll 待授权 → 成功入池 → 会话失效', async () => {
  let phase = 'pending';
  const { add, state, dir } = makeAdd({
    minimaxAuth: {
      startMiniMaxLogin: async () => ({ url: 'https://account.minimax.cn/oauth?code=1', userCode: 'ABC', deviceCode: 'dc', verifier: 'v', expiresInMs: 300000, intervalMs: 3000 }),
      pollMiniMaxLogin: async () => (phase === 'pending' ? { status: 'pending' } : { status: 'ok', tokens: { accessToken: 'at', refreshToken: 'rt', expiresAt: '2030-01-01T00:00:00Z', uid: 'uid1', name: '甲', email: 'a@x' } }),
    },
  });
  const s = await add.minimaxStart();
  assert.equal(s.ok, true);
  assert.equal(s.userCode, 'ABC');
  assert.equal(s.expiresIn, 300);
  assert.equal((await add.minimaxPoll({ sessionId: s.sessionId })).status, 'pending');
  phase = 'ok';
  const ok = await add.minimaxPoll({ sessionId: s.sessionId });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.account.uid, 'uid1');
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state/minimax-accounts.json'), 'utf8'));
  assert.equal(saved.length, 1);
  assert.equal(saved[0].accessToken, 'at');
  assert.equal(state.changes, 1);
  assert.equal((await add.minimaxPoll({ sessionId: s.sessionId })).ok, false); // 会话已消费
});

test('Loomy 短信：按手机号/uid 合并写 loomy-accounts.json', async () => {
  const { add, dir } = makeAdd({
    loomyAuth: {
      sendLoomySms: async (phone) => ({ success: true, msgid: 'msg-1', phone }),
      loginLoomyBySms: async ({ phone }) => ({ session: 'sess-1', userid: 'L9', phone }),
    },
  });
  assert.equal((await add.loomySmsSend({ phone: '123' })).ok, false);
  const sent = await add.loomySmsSend({ phone: '13800138000' });
  assert.equal(sent.msgid, 'msg-1');
  const login = await add.loomySmsLogin({ phone: '13800138000', code: '123456', msgid: 'msg-1' });
  assert.equal(login.ok, true);
  assert.equal(login.account.userId, 'L9');
  const arr = JSON.parse(fs.readFileSync(path.join(dir, 'state/loomy-accounts.json'), 'utf8'));
  assert.equal(arr.length, 1);
  assert.equal(arr[0].session, 'sess-1');
  assert.equal(arr[0].baseUrl, 'https://loomyad.xunfei.cn/api/v1');
  // 同 uid 再登一次是替换不是追加
  await add.loomySmsLogin({ phone: '13800138000', code: '123456', msgid: 'msg-1' });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'state/loomy-accounts.json'), 'utf8')).length, 1);
});

test('Loomy 微信：回调换票按 userId 合并；失败透出原因', async () => {
  const { add, dir } = makeAdd({
    loomyWechat: {
      createLoomyWechatQr: async () => ({ url: 'https://open.weixin.qq.com/connect/qrconnect?x=1', state: 'st', expiresIn: 600 }),
      exchangeLoomyWechat: async (u) => {
        if (u.includes('bad')) throw new Error('授权码与本次扫码不匹配');
        return { credential: { userId: 'L7', session: 'sess-wx', baseUrl: 'https://loomyad.xunfei.cn/api/v1', expiresAt: 1 }, webCookie: null, needPhone: false };
      },
    },
  });
  const st = await add.loomyWechatStart();
  assert.equal(st.ok, true);
  assert.equal(st.state, 'st');
  assert.equal((await add.loomyWechatComplete({ callbackUrl: 'bad' })).ok, false);
  const ok = await add.loomyWechatComplete({ callbackUrl: 'https://loomy.xunfei.cn/oauth/wechat/callback?code=c&state=st' });
  assert.equal(ok.ok, true);
  assert.equal(ok.account.userId, 'L7');
  const arr = JSON.parse(fs.readFileSync(path.join(dir, 'state/loomy-accounts.json'), 'utf8'));
  assert.equal(arr[0].userId, 'L7');
  assert.equal(arr[0].session, 'sess-wx');
});

test('remove: minimax / loomy 从账号文件删除；找不到报错', async () => {
  const { add, dir } = makeAdd();
  const mmFile = path.join(dir, 'state/minimax-accounts.json');
  fs.writeFileSync(mmFile, JSON.stringify([{ uid: 'u1', accessToken: 'a' }, { uid: 'u2', accessToken: 'b' }]));
  const lyFile = path.join(dir, 'state/loomy-accounts.json');
  fs.writeFileSync(lyFile, JSON.stringify([{ userId: 'L1', session: 's' }]));
  assert.equal((await add.remove({ provider: 'minimax', key: 'u1' })).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(mmFile, 'utf8')).map((a) => a.uid), ['u2']);
  assert.equal((await add.remove({ provider: 'minimax', key: 'nope' })).ok, false);
  assert.equal((await add.remove({ provider: 'loomy', key: 'L1' })).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(lyFile, 'utf8')), []);
  assert.equal((await add.remove({ provider: 'unknown', key: 'x' })).ok, false);
});

test('remove: paid 槽从 providers 删除并从所有 route.chain 剔除；ginka 清 key', async () => {
  const { add, state } = makeAdd();
  assert.equal(state.cfg.providers.apikey_1.placeholder, true);
  const r = await add.remove({ provider: 'paid', key: 'apikey_1' });
  assert.equal(r.ok, true);
  assert.equal(state.cfg.providers.apikey_1, undefined);
  assert.deepEqual(state.cfg.routes['pool-main'].chain, [{ provider: 'ginka_free' }]);
  assert.equal((await add.remove({ provider: 'paid', key: 'apikey_1' })).ok, false); // 已删
  assert.equal((await add.remove({ provider: 'paid', key: 'loomy' })).ok, false);   // 非兜底槽不能删

  const g = await add.remove({ provider: 'ginka', key: 'ginka_free' });
  assert.equal(g.ok, true);
  assert.equal(state.cfg.providers.ginka_free.apiKey, '');
  assert.equal((await add.remove({ provider: 'ginka', key: 'ginka_free' })).ok, true); // 幂等
});

test('ginkaClear: 置空 apiKey，保留 provider 与路由', async () => {
  const { add, state } = makeAdd();
  const r = await add.ginkaClear();
  assert.equal(r.ok, true);
  assert.equal(r.cleared, true);
  assert.equal(state.cfg.providers.ginka_free.apiKey, '');
  assert.ok(state.cfg.routes['pool-main'].chain.some((e) => e.provider === 'ginka_free'));
});

test('豆包：代理 doubao-proxy 的 /login/*，状态映射正确', async () => {
  const calls = [];
  let pollBody = { loginId: 'lg1', status: 'waiting_scan', loggedIn: false, message: '等待扫码…' };
  const { add, state } = makeAdd({
    fetchImpl: async (url, opts) => {
      calls.push({ url, method: opts?.method || 'GET', key: opts?.headers?.['x-api-key'] });
      if (url.includes('/login/start')) return fakeResponse(200, { slot: 2, loginId: 'lg1', qrDataUrl: 'data:image/png;base64,AAAA', expiresAt: '2026-12-30T12:00:00Z', status: 'waiting_scan', message: '请扫码' });
      if (url.includes('/login/poll')) return fakeResponse(200, pollBody);
      return fakeResponse(404, { error: 'not found' });
    },
  });
  const s = await add.doubaoStart({ slot: 2 });
  assert.equal(s.ok, true);
  assert.equal(s.slot, 2);
  assert.match(s.qrDataUrl, /^data:image\/png/);
  assert.ok(calls[0].url.includes('/login/start?slot=2'));
  assert.equal(calls[0].key, 'db-key');

  assert.equal((await add.doubaoPoll({ slot: 2, loginId: 'lg1' })).status, 'waiting_scan');
  assert.ok(calls.at(-1).url.includes('/login/poll?slot=2&loginId=lg1'));

  pollBody = { loginId: 'lg1', status: 'verification_required', loggedIn: false, message: '请验证', verification: { mobile: '138****8000', smsAvailable: true, ways: [] } };
  const v = await add.doubaoPoll({ slot: 2, loginId: 'lg1' });
  assert.equal(v.status, 'verification_required');
  assert.equal(v.mobile, '138****8000');

  pollBody = { loginId: 'lg1', status: 'confirmed', loggedIn: true, message: '登录成功' };
  const ok = await add.doubaoPoll({ slot: 2, loginId: 'lg1' });
  assert.equal(ok.status, 'ok');
  assert.equal(state.changes, 1);

  pollBody = { loginId: 'lg1', status: 'expired', loggedIn: false, message: '二维码已过期' };
  assert.equal((await add.doubaoPoll({ slot: 2, loginId: 'lg1' })).status, 'expired');
});

test('豆包：二次验证发码/校验、移除槽走 /admin/logout', async () => {
  const calls = [];
  const { add } = makeAdd({
    fetchImpl: async (url, opts) => {
      calls.push({ url, method: opts?.method || 'GET' });
      if (url.includes('/login/send-code')) return fakeResponse(200, { ok: true, mobile: '138****8000', message: '验证码已发送' });
      if (url.includes('/login/verify-code')) return fakeResponse(200, { ok: true, status: 'confirmed', loggedIn: true, message: '登录成功' });
      if (url.includes('/admin/logout')) return fakeResponse(200, { ok: true, slot: 3 });
      return fakeResponse(404, { error: 'not found' });
    },
  });
  const sent = await add.doubaoSmsSend({ loginId: 'lg1' });
  assert.equal(sent.ok, true);
  assert.ok(calls[0].url.includes('loginId=lg1'));
  const ver = await add.doubaoSmsVerify({ loginId: 'lg1', code: '123456' });
  assert.equal(ver.status, 'ok');
  assert.equal((await add.remove({ provider: 'doubao', key: '3' })).ok, true);
  assert.ok(calls.at(-1).url.endsWith('/admin/logout?slot=3'));
  assert.equal(calls.at(-1).method, 'POST');
});

test('WorkBuddy：免密拿 cookie 调 /codebuddyFE/auth/*；移除按 index 删除', async () => {
  const calls = [];
  const { add, state } = makeAdd({
    fetchImpl: async (url, opts) => {
      calls.push({ url, method: opts?.method || 'GET', cookie: opts?.headers?.cookie, body: opts?.body });
      if (url.endsWith('/login')) return fakeResponse(200, { ok: true }, { 'set-cookie': 'wb_session=abc; Path=/; HttpOnly' });
      if (url.includes('/codebuddyFE/auth/start')) return fakeResponse(200, { success: true, auth_state: 'st1', verification_uri_complete: 'https://copilot.tencent.com/auth?state=st1', expires_in: 1800 });
      if (url.includes('/codebuddyFE/auth/poll')) {
        const b = JSON.parse(opts.body);
        if (b.auth_state !== 'st1') return fakeResponse(200, { status: 'error', message: '无效的 auth_state' });
        return fakeResponse(200, { status: 'success', saved: true, user_info: { user_id: '13800138000', email: 'x@y', name: '甲' } });
      }
      if (url.endsWith('/codebuddyFE/credentials')) return fakeResponse(200, { credentials: [{ index: 0, userId: '13800138000', email: 'x@y' }, { index: 1, userId: 'u2' }] });
      if (url.endsWith('/codebuddyFE/credentials/delete')) return fakeResponse(200, { message: '凭证删除成功' });
      return fakeResponse(404, { error: 'not found' });
    },
  });
  const s = await add.workbuddyStart();
  assert.equal(s.ok, true);
  assert.equal(s.authState, 'st1');
  assert.ok(calls.some((c) => c.cookie === 'wb_session=abc'));

  const p = await add.workbuddyPoll({ authState: 'st1' });
  assert.equal(p.status, 'ok');
  assert.equal(p.account.userId, '13800138000');
  assert.equal(state.changes, 1);
  assert.equal((await add.workbuddyPoll({ authState: 'bad' })).ok, false);

  assert.equal((await add.remove({ provider: 'workbuddy', key: 'u2' })).ok, true);
  const del = calls.at(-1);
  assert.ok(del.url.endsWith('/codebuddyFE/credentials/delete'));
  assert.deepEqual(JSON.parse(del.body), { index: 1 });
});

test('豆包 CLI：代理 /login/cli/start|status|cancel 与 /admin/accounts', async () => {
  const calls = [];
  const { add, state } = makeAdd({
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/admin/accounts')) return fakeResponse(200, { accounts: [{ key: 'slot-1', loggedIn: false }, { key: 'slot-2', loggedIn: true, userId: 'u2' }] });
      if (url.endsWith('/admin/status')) return fakeResponse(200, { slots: [{ slot: 1, loggedIn: true }] });
      if (url.includes('/login/cli/start?slot=1')) return fakeResponse(200, { ok: true, slot: 1, loggedIn: false, qrDataUrl: 'data:image/png;base64,AAA' });
      if (url.includes('/login/cli/status?slot=1')) return fakeResponse(200, { ok: true, slot: 1, loggedIn: true, userId: 'u1', running: false });
      if (url.includes('/login/cli/cancel?slot=1')) return fakeResponse(200, { ok: true, slot: 1 });
      return fakeResponse(404, { error: 'not found' });
    },
  });
  const ls = await add.list();
  assert.equal(ls.doubaoCli.length, 2);
  assert.equal(ls.doubaoCli[1].loggedIn, true);
  assert.equal(ls.doubaoBase, 'http://127.0.0.1:8791');

  const st = await add.doubaoCliStart({ slot: 1 });
  assert.equal(st.ok, true);
  assert.equal(st.qrDataUrl, 'data:image/png;base64,AAA');

  const p = await add.doubaoCliStatus({ slot: 1 });
  assert.equal(p.loggedIn, true);
  assert.equal(p.userId, 'u1');
  assert.equal(state.changes, 1);

  const c = await add.doubaoCliCancel({ slot: 1 });
  assert.equal(c.ok, true);
  assert.ok(calls.some((u) => u.includes('/login/cli/cancel?slot=1')));
});
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { orderCandidates } from '../lib/accounts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const POOL = path.join(__dirname, '..', 'pool.mjs');
const POOL_PORT = 18794;
const KEY = 'pool-local-key';

// ───────────────────────── 纯函数：orderCandidates ─────────────────────────

test('orderCandidates: 余额降序、粘性号最前、未知垫底、冷却过滤、同余额保持文件顺序', () => {
  const accounts = [
    { key: 'a', label: 'A', token: 't' },
    { key: 'b', label: 'B', token: 't' },
    { key: 'c', label: 'C', token: 't' },
    { key: 'd', label: 'D', token: 't' },
  ];
  const out = orderCandidates(accounts, { balances: { a: 0, b: 400, c: 400 }, isCooled: (k) => k === 'a' });
  assert.deepEqual(out.map((x) => x.key), ['b', 'c', 'd']);
  assert.equal(out[0].key, 'b'); // c 与 b 同余额 → 文件顺序 b 在前
  const out2 = orderCandidates(accounts, { balances: { b: 400, a: 0 }, preferredKey: 'a', isCooled: (k) => k === 'd' });
  assert.deepEqual(out2.map((x) => x.key), ['b', 'c']); // a 积分归零被跳过，冷却的 d 也过滤
});

test('orderCandidates: 积分归零（余额 ≤ 0）直接过滤，粘性也救不回来；skipZero:false 可关闭', () => {
  const accounts = [
    { key: 'zero', label: 'Z', token: 't' },
    { key: 'neg', label: 'N', token: 't' },
    { key: 'ok', label: 'O', token: 't' },
  ];
  const balances = { zero: 0, neg: -5, ok: 12 };
  const out = orderCandidates(accounts, { balances, preferredKey: 'zero' });
  assert.deepEqual(out.map((x) => x.key), ['ok']);
  const out2 = orderCandidates(accounts, { balances, skipZero: false });
  assert.deepEqual(out2.map((x) => x.key), ['ok', 'zero', 'neg']); // 兼容旧行为：0 排最后、负数更后
});

test('orderCandidates: 空列表 / 空的 balances 都安全', () => {
  assert.deepEqual(orderCandidates([]), []);
  const out = orderCandidates([{ key: 'x' }, { key: 'y' }], {});
  assert.deepEqual(out.map((x) => x.key), ['x', 'y']); // 都未知 → 文件顺序
});

// ───────────────────────── e2e：假上游 + pool 子进程 ─────────────────────────

function startFake(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function waitHealth(url, timeoutMs = 10000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try { const r = await fetch(url); if (r.ok) return resolve(); } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error('health timeout'));
      setTimeout(tick, 200);
    };
    tick();
  });
}

let poolProc, tmpDir;
let mmFake, loomyFake, otherFake;
const mmSeen = [];      // 收到的 Bearer token / x-api-key
const loomySeen = [];
let mmModeByToken = {}; // token -> 'ok' | '402' | '401'
let mmFlip = false;     // true 时 tok-a 余额 999、tok-b 400；否则 tok-a 0、tok-b 400
let mmZeroBoth = false; // true 时两个号积分都为 0（验证 zero_credit 直接跳过）
let loomyMode = 'ok';
let loomyZeroA = true;  // true 时 sess-a 积分 0（被 zero_credit 跳过）

const post = (route, content, headers = {}) => fetch(`http://127.0.0.1:${POOL_PORT}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': KEY, ...headers },
  body: JSON.stringify({ model: route, max_tokens: 16, messages: [{ role: 'user', content }] }),
});
const adminGet = (p) => fetch(`http://127.0.0.1:${POOL_PORT}${p}`, { headers: { 'x-api-key': KEY } });
const resetCooldown = () => fetch(`http://127.0.0.1:${POOL_PORT}/admin/reset-cooldown`, { method: 'POST', headers: { 'x-api-key': KEY } });

before(async () => {
  mmFake = await startFake((req, res) => {
    if (req.url === '/matrix/api/v1/commerce/get_membership_info') {
      const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
      const bal = mmZeroBoth ? 0 : (mmFlip ? (auth === 'tok-a' ? 999 : 400) : (auth === 'tok-a' ? 0 : 400));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ op_credit_summary: { total_remaining_amount: bal } }));
      return;
    }
    if (req.url === '/v1/messages') {
      const auth = String(req.headers.authorization || req.headers['x-api-key'] || '').replace(/^Bearer /, '');
      mmSeen.push(auth);
      const mode = mmModeByToken[auth] || 'ok';
      if (mode === '402') {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'error', error: { type: 'insufficient_balance_error', message: 'insufficient balance' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_mm_' + auth, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-' + auth }], usage: { input_tokens: 1, output_tokens: 1 } }));
      return;
    }
    res.writeHead(404); res.end('nf');
  });

  loomyFake = await startFake((req, res) => {
    if (req.url === '/api/workspace/auth/points-summary') {
      const tok = req.headers.token;
      const d = tok === 'sess-a'
        ? (loomyZeroA ? { permanent: 0, daily: 0 } : { permanent: 500, daily: 0 })
        : { permanent: 0, daily: 2000 };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: d }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const auth = String(req.headers.authorization || '').replace(/^Bearer /, '');
      loomySeen.push(auth);
      if (loomyMode === '402') {
        res.writeHead(402, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: '积分余额不足', type: 'insufficient_quota', code: 402 } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl_1', object: 'chat.completion', model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      return;
    }
    res.writeHead(404); res.end('nf');
  });

  otherFake = await startFake((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_other', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'from-other' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-multi-'));
  fs.mkdirSync(path.join(tmpDir, 'state'), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'state', 'minimax-accounts.json'), JSON.stringify([
    { uid: 'mm-a', name: 'A', accessToken: 'tok-a', refreshToken: 'rt-a', expiresAt: '2099-01-01T00:00:00.000Z' },
    { uid: 'mm-b', name: 'B', accessToken: 'tok-b', refreshToken: 'rt-b', expiresAt: '2099-01-01T00:00:00.000Z' },
  ], null, 2));
  fs.writeFileSync(path.join(tmpDir, 'state', 'loomy-accounts.json'), JSON.stringify([
    { userId: 'ly-a', session: 'sess-a', phone: '138000' },
    { userId: 'ly-b', session: 'sess-b', phone: '139000' },
  ], null, 2));

  const cfg = {
    listen: `127.0.0.1:${POOL_PORT}`,
    poolApiKey: KEY,
    defaultRoute: 'mm-route',
    providers: {
      minimax: { type: 'anthropic', baseUrl: `http://127.0.0.1:${mmFake.port}`, apiKey: 'tok-fallback', model: 'm', accountsKind: 'minimax', accountsFile: 'state/minimax-accounts.json', balanceBase: `http://127.0.0.1:${mmFake.port}`, balanceTtlMs: 30 },
      loomy: { type: 'openai', baseUrl: `http://127.0.0.1:${loomyFake.port}`, apiKey: 'sess-fallback', model: 'm', accountsKind: 'loomy', accountsFile: 'state/loomy-accounts.json', balanceBase: `http://127.0.0.1:${loomyFake.port}`, balanceTtlMs: 30 },
      other: { type: 'anthropic', baseUrl: `http://127.0.0.1:${otherFake.port}`, apiKey: 'k3', model: 'm' },
    },
    routes: {
      'mm-route': { chain: [{ provider: 'minimax', model: 'm' }] },
      'mm-then-other': { chain: [{ provider: 'minimax', model: 'm' }, { provider: 'other', model: 'm' }] },
      'loomy-route': { chain: [{ provider: 'loomy', model: 'm' }] },
    },
  };
  fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify(cfg), 'utf8');
  poolProc = spawn(process.execPath, [POOL], { env: { ...process.env, CREDIT_HUB_CONFIG: path.join(tmpDir, 'config.json'), CREDIT_HUB_DATA: tmpDir }, stdio: 'ignore', windowsHide: true });
  await waitHealth(`http://127.0.0.1:${POOL_PORT}/health`);
});

after(() => {
  try { poolProc?.kill(); } catch {}
  try { mmFake?.server.close(); } catch {}
  try { loomyFake?.server.close(); } catch {}
  try { otherFake?.server.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('按余额选号：mm-a 余额 0 / mm-b 余额 400 → 直接走 mm-b，access 日志 acct=mm-b', async () => {
  mmSeen.length = 0;
  const r = await post('mm-route', 'hi');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_mm_tok-b');
  assert.deepEqual(mmSeen, ['tok-b']); // mm-a 余额 0 → 打 zero_credit 标签直接跳过，不打上游
  await new Promise((r) => setTimeout(r, 200));
  const log = fs.readFileSync(path.join(tmpDir, 'logs', 'pool-access.log'), 'utf8');
  assert.match(log, /<- minimax \(m\) acct=mm-b /);
});

test('账号级失败换号 → 两个号都 402 后落链上下一个 provider；账号冷却、不冷却 provider', async () => {
  await resetCooldown();
  mmFlip = true; // 两个号都还有积分：tok-a 999、tok-b 400 → 按余额 a 先、b 后
  mmModeByToken['tok-b'] = '402';
  mmModeByToken['tok-a'] = '402';
  mmSeen.length = 0;
  const r = await post('mm-then-other', 'hi2');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_other');
  assert.deepEqual(mmSeen, ['tok-a', 'tok-b']); // 按余额序 a 先、b 后
  const m = await (await adminGet('/admin/metrics')).json();
  assert.ok(m.providers.minimax.accountCooldowns['mm-b'] > Date.now());
  assert.ok(m.providers.minimax.accountCooldowns['mm-a'] > Date.now());
  assert.equal(m.providers.minimax.cooldownUntil, null);
  mmFlip = false;
});

test('两号都在冷却 → 直接 no_account 落到 other，不再打 minimax', async () => {
  mmSeen.length = 0;
  const r = await post('mm-then-other', 'hi3');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.id, 'msg_other');
  assert.deepEqual(mmSeen, []);
  mmModeByToken = {};
});

test('积分归零的号直接打 zero_credit 标签跳过：tried 带标签、不打上游、metrics 标 zeroCredit', async () => {
  await resetCooldown();
  mmZeroBoth = true;
  mmSeen.length = 0;
  const r = await post('mm-route', 'hi-zero');
  assert.equal(r.status, 502);
  const j = await r.json();
  assert.ok(j.tried.some((t) => t === 'minimax: zero_credit(mm-a,mm-b)'), JSON.stringify(j.tried));
  assert.deepEqual(mmSeen, []); // 两个号都没被请求过
  const m = await (await adminGet('/admin/metrics')).json();
  assert.ok(m.accounts.minimax.accounts.every((a) => a.zeroCredit === true && a.balance === 0));
  mmZeroBoth = false;
});

test('粘性：s1 在 mm-b 成功后，余额翻转使 mm-a 更高，同会话仍优先 mm-b；新会话走 mm-a', async () => {
  await resetCooldown();
  mmFlip = false;
  mmSeen.length = 0;
  const r1 = await post('mm-route', 'sticky-s1', { 'x-session-id': 's1' });
  assert.equal(r1.status, 200);
  assert.equal(mmSeen.at(-1), 'tok-b');
  mmFlip = true; // tok-a 999 > tok-b 400，且 TTL 30ms 后余额缓存会刷新
  // sticky 的 conversationKey：显式 x-session-id 为 'h:s1'；首条 user 恒为 'sticky-s1'。r1 之后 ck 指向 mm-b。
  await new Promise((r) => setTimeout(r, 60));
  mmSeen.length = 0;
  const r2 = await post('mm-route', 'sticky-s1-again', { 'x-session-id': 's1' });
  assert.equal(r2.status, 200);
  assert.equal(mmSeen.at(-1), 'tok-b'); // 粘性优先于余额
  mmSeen.length = 0;
  const r3 = await post('mm-route', 'new-session', { 'x-session-id': 's2' });
  assert.equal(r3.status, 200);
  assert.equal(mmSeen.at(-1), 'tok-a'); // 新会话按余额
  mmFlip = false;
});

test('loomy（openai 类型）多账号按余额选号：sess-a 积分 0 → 打 zero_credit 跳过，走 sess-b，日志 acct=ly-b', async () => {
  loomySeen.length = 0;
  const r = await post('loomy-route', 'hi-loomy');
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.type, 'message');
  assert.equal(j.content[0].text, 'hi');
  assert.deepEqual(loomySeen, ['sess-b']); // 积分 0 的 sess-a 没被请求
  await new Promise((r) => setTimeout(r, 200));
  const log = fs.readFileSync(path.join(tmpDir, 'logs', 'pool-access.log'), 'utf8');
  assert.match(log, /<- loomy \(m\) acct=ly-b /);
});

test('loomy：两个号都有积分时 sess-b 402 仍会试 sess-a；两者都失败 → 502 且账号冷却', async () => {
  await resetCooldown();
  loomyZeroA = false; // sess-a 500 分、sess-b 2000 分 → b 先 a 后
  loomyMode = '402';
  loomySeen.length = 0;
  const r = await post('loomy-route', 'hi-loomy2');
  assert.equal(r.status, 502);
  assert.deepEqual(loomySeen, ['sess-b', 'sess-a']);
  const m = await (await adminGet('/admin/metrics')).json();
  assert.ok(m.providers.loomy.accountCooldowns['ly-b'] > Date.now());
  assert.ok(m.providers.loomy.accountCooldowns['ly-a'] > Date.now());
  loomyMode = 'ok';
  loomyZeroA = true;
});

test('/admin/metrics 的 accounts 含 minimax/loomy 账号快照且不泄露 token', async () => {
  const m = await (await adminGet('/admin/metrics')).json();
  assert.ok(m.accounts && m.accounts.minimax && m.accounts.loomy);
  const ms = m.accounts.minimax.accounts.map((a) => a.key).sort();
  assert.deepEqual(ms, ['mm-a', 'mm-b']);
  const raw = JSON.stringify(m.accounts);
  assert.ok(!raw.includes('tok-a') && !raw.includes('tok-b') && !raw.includes('sess-a') && !raw.includes('sess-b'));
  // 每个号带 zeroCredit 标签（给页面/排查用）
  assert.ok(m.accounts.minimax.accounts.every((a) => typeof a.zeroCredit === 'boolean'));
  assert.ok(m.accounts.loomy.accounts.every((a) => typeof a.zeroCredit === 'boolean'));
});

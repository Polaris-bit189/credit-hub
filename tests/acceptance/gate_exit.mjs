// Gate-Cmd: node --test tests/acceptance/gate_exit.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectAuth } from '../../doubao-proxy/direct-auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-exit-key';
const VAULT_FORMAT = 'doubao-auth-vault/aes256gcm/v1';
const LIMITS_DEFAULT = { perSlotConcurrency: 2, queueTimeoutMs: 120000, largeRequestBytes: 131072, largeRequestBudget: 6, largeRequestWindowMs: 120000 };
const USAGE_KEYS = ['days', 'sinceDay', 'total', 'ok', 'errors', 'inputTokens', 'outputTokens', 'avgDurationMs', 'avgTtftMs', 'byDay', 'byChannel', 'byModel', 'byAccount'];

const M3_POOL_FILES = new Set(['lib/selfcheck.mjs', 'lib/ui-data.mjs']);
const POOL_BASELINE_SHA256 = {
  'checkin.py': '84652c1dfd421a6c43faeb6915085f5a5f771d814dcb6976aa1bbc466d86b008',
  'lib/account-add.mjs': '44013251760cd426b1d5ed8b87543aeab8392c87caed2e89cee12c8638279daf',
  'lib/accounts.mjs': '47ffcc4ce4d4eef94e51373546af60c0526862ad6dba8110510340b6373b247e',
  'lib/app.mjs': '12afb2190f48f5edde3c9e07b6e26c701ccee06a8cee44377920f7a535431a89',
  'lib/config-actions.mjs': '2bad033d947c33588542ea189f874b600c3ca4ddabc0672558227512cb54442d',
  'lib/config.mjs': '6de1e14f81b1c797367ef685ffa264a222533737f85eee755cd1822fff27b47f',
  'lib/context-limits.mjs': '0636f4993932d25cf275d85ebc9e708b1e1aa4737fe546bcf9250f379c4ea3da',
  'lib/daily-mark.mjs': 'adb4761fe09134fa70f77a020d594f954fe302dd20a025b2a8ba91aea504106f',
  'lib/dispatch.mjs': 'e09f982d235cee2980a360b1eeee0779bd4b2d4182b94a81d864c1161cbcf8d6',
  'lib/failover.mjs': '5056acd66de908f0dc19f08b6660bde8092040c8e27b2c7b08d36acd0098d513',
  'lib/health.mjs': '8b2338e0c0a38ab47508374d80ecd27a54844e8569d20d8410baeb171e2af160',
  'lib/http-util.mjs': '1d0ce510d15d0d6719a368d6c75a94d3be4211525c41e9c164ab7243bb3d0597',
  'lib/logger.mjs': 'cd2e41266216c8965b68840951be93609ff5f2d71d9589a91f56ed4c84f0d3d4',
  'lib/message-dispatch.mjs': 'ae64c53271535508b156852453f57a6a0bd7fc7e1df0bc56af867caa7e33a5d9',
  'lib/openai-adapter.mjs': '1097e31fb37fe93bcc3870bba9e9855daf73388a17877fd0b11f58fd387c8bc9',
  'lib/provider-call.mjs': '0b2ca250a19ecf025bf9f07a1c71b7a7ca224dd3b8016bfddc14233487135f49',
  'lib/repair-actions.mjs': 'd86d8fbdb12e62788306993ce163bcefc88dd1c2ceefb3303c3d3bd78d4a5149',
  'lib/repair-planner.mjs': '1227dc770035beb085d009f6dac2e6a8c75d2b529d9a4af827251f02abd09a9e',
  'lib/repair-store.mjs': '1c0cd8e78d66d1917cd0c6ca5f4cf5b0e54b83a73892356bd9c7d8bab142d54f',
  'lib/repair-worker.mjs': '86cac01adf7a7a100d785ef93d66adb84a21759b6d552a6f03779ccba16520ee',
  'lib/selfcheck-host.mjs': 'e8f298217c916e2f188c3280ae629fc9128a5bb8f0cd11303c056c4929c8e8a0',
  'lib/selfcheck-report.mjs': '59d37aeb768a3b32eac56f61e4db007b6a78ab5cd71b352522131be3c1cb61be',
  'lib/selfcheck.mjs': 'c0b8f173d837d5d3c69b9dcba1a2c5432e88834bd5a7c87d3ae5034b88f5f971',
  'lib/stickiness.mjs': 'f9719147e34643873d5c54aa9aaa71e19ec4aba62b3609d95e1e259875ba76ed',
  'lib/tokens.mjs': '0c7364ea9095fa5409492268f96d6837a8bab550bae8028a9c0e0713f1624fb9',
  'lib/ui-data.mjs': '71ace6b204b22a447b914e1886f87cdd914ea75179c8fa4b798e18e33ce1868c',
  'lib/upstream-errors.mjs': '917c70141e591b4f5b43c72b50f5204dc6d7e950e65beaa7a65050323fa50ddf',
  'lib/upstream.mjs': '0fc9050081abc391b630409a01fca41095ade555b7259b335bb075ea27bde433',
  'loomy-auth.mjs': 'c123a5f1f78f536f6a6dea360367b65de5a0260f7edda439e74dc6b0f50324e2',
  'loomy-checkin.mjs': 'a959bf128faff1a980ba6650fcf6b987df2116384e5e33a40e281cbc16b63c93',
  'loomy-client.mjs': '121f3f5f3388aaba07c1aa8f56030d7fa68efc5fed435d75c60443f5003df40f',
  'loomy-login-server.mjs': '64b93af2267824fd09997ff0f20b0104ae731d01a8e9c4bb480e643c8ab72717',
  'loomy-login.mjs': '5de587b1da0253e17cc11a38d4fdf6ce90b930552004d2b51bb30708b6042a89',
  'loomy-sms-page.mjs': '52adf39a8519a39948ccd3f3ed972886c66b6832046dfc85649983d87cfebd54',
  'loomy-wechat.mjs': 'e176f175ca9d014a1cb263a175fd877e0283e3b4f84e866d3e26c45ea6058ccd',
  'minimax-auth.mjs': '569f84c91983cda032442637753f7252d6e355782305fae610e05eb5663fec0d',
  'minimax-checkin.mjs': '57640d72b94904022d183faa4da7d0615adf8c026a561f131b1cdde421357b24',
  'minimax-web-checkin.mjs': '1e8e5c6ab9e16635c039be0ad799974cfd6e0f866592b421c1af42a887d948b5',
  'minimax-web-login.mjs': 'cc98f50708be0d35753bc5356bc7bb4ff7467d54b6bae67780acaf94ab413b65',
  'pool.mjs': '3490b58b2f5bb155c744e1658ca13ab7c02b6fd029dbcd13ba72c177e1bf9b96',
  'selfcheck.py': 'f243b31079164066037951005f29e86304d5cf03dd67a29f6c2b8fb568f72575',
  'web/app.js': 'd4187cc58d6ab3ad758a4c97065b228dc4fc383c08d2f77df2a38a2e22533569',
  'web/index.html': 'ad708f8481eab4129698a9e0cc7e55b79e61ad72f7feda6c18119b5681da19d4',
  'web/styles.css': '4ecaefd39b4c31e6d852e4f34ab6a9deff1eaa476cf5b9ea0479360759e190a5',
};

let tmpDir;
let srv;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function waitHealth(base, proc, getStderr, timeoutMs = 15000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      if (proc.exitCode !== null) return reject(new Error(`server exited early code=${proc.exitCode}\n${getStderr()}`));
      try {
        const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) return resolve();
      } catch {}
      if (Date.now() - start > timeoutMs) return reject(new Error(`health timeout\n${getStderr()}`));
      setTimeout(tick, 100);
    };
    tick();
  });
}

async function startServer({ dataDir, config = {} }) {
  const port = await freePort();
  const cfgPath = path.join(dataDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${port}`, apiKey: API_KEY, slots: 2, chatTimeoutMs: 5000, ...config }), 'utf8');
  let stderr = '';
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DOUBAO_PROXY_CONFIG: cfgPath, DOUBAO_PROXY_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (d) => { stderr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  try {
    await waitHealth(base, proc, () => stderr);
  } catch (e) {
    try { proc.kill(); } catch {}
    throw e;
  }
  return { proc, base };
}

async function stopServer(server) {
  if (!server?.proc || server.proc.exitCode !== null) return;
  try { server.proc.kill(); } catch {}
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 3000);
    t.unref?.();
    server.proc.once('exit', () => { clearTimeout(t); resolve(); });
  });
}

async function req(url, { timeout = 6000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

function mkTmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
}

function quietAuth(extra = {}) {
  return createDirectAuth({
    getConfig: () => ({ checkinCookie: '' }),
    discoverCookie: async () => undefined,
    loadCliSession: () => undefined,
    queryCliDevice: () => undefined,
    log: { debug() {}, warn() {}, info() {} },
    ...extra,
  });
}

before(async () => {
  tmpDir = mkTmp('doubao-gate-exit-');
  srv = await startServer({ dataDir: tmpDir, config: { apiKey: API_KEY, slots: 2 } });
});

after(async () => {
  if (srv) await stopServer(srv);
  if (tmpDir) rmDir(tmpDir);
});

function postMessages(body, key = API_KEY, timeout = 6000) {
  return req(`${srv.base}/v1/messages`, {
    method: 'POST',
    timeout,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: JSON.stringify(body),
  });
}

// ---- M1 出口标准 1 ----
test('exit 1: node --test "tests/*.test.mjs" suite passes with zero skipped', () => {
  const testsDir = path.join(REPO, 'tests');
  const files = fs.readdirSync(testsDir)
    .filter((f) => f.endsWith('.test.mjs') && fs.statSync(path.join(testsDir, f)).isFile())
    .sort();
  assert.ok(files.length > 0, 'expected existing test files');
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(process.execPath, ['--test', ...files.map((f) => path.join('tests', f))], {
    cwd: REPO,
    env: childEnv,
    encoding: 'utf8',
    timeout: 120000,
  });
  const out = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(res.status, 0, `test suite failed\n${out.slice(-4000)}`);
  assert.match(out, /(?:#|ℹ)\s*skipped\s+0\b/, 'no skipped tests');
  const total = out.match(/(?:#|ℹ)\s*tests\s+(\d+)/);
  const pass = out.match(/(?:#|ℹ)\s*pass\s+(\d+)/);
  assert.ok(total && Number(total[1]) > 0, 'tests count > 0');
  assert.ok(pass && Number(pass[1]) === Number(total[1]), 'all tests passed');
});

// ---- M1 出口标准 2 ----
test('exit 2: isolated startup smoke responds on health/models/admin endpoints', async () => {
  const health = await req(`${srv.base}/health`);
  assert.equal(health.status, 200);
  assert.equal(health.json.ok, true);
  assert.equal(health.json.slots, 2);

  const t0 = Date.now();
  const v1models = await req(`${srv.base}/v1/models`, { timeout: 5000 });
  assert.equal(v1models.status, 200);
  assert.equal(v1models.json.object, 'list');
  assert.equal(v1models.json.has_more, false);
  assert.ok(Array.isArray(v1models.json.data) && v1models.json.data.length >= 1);
  assert.ok(Date.now() - t0 < 4500, '/v1/models hung on unlogged slots');

  const headers = { headers: { 'x-api-key': API_KEY } };
  const status = await req(`${srv.base}/admin/status`, headers);
  assert.equal(status.status, 200);
  assert.ok(Array.isArray(status.json.slots));
  assert.equal(status.json.slots.length, 2);
  for (const s of status.json.slots) {
    for (const k of ['slot', 'loggedIn', 'source', 'models']) {
      assert.ok(Object.prototype.hasOwnProperty.call(s, k), `status slot missing ${k}`);
    }
  }

  const t1 = Date.now();
  const balances = await req(`${srv.base}/admin/balances`, headers);
  assert.equal(balances.status, 200);
  assert.ok(Array.isArray(balances.json.slots));
  assert.equal(balances.json.slots.length, 2);
  assert.equal(balances.json.slots[0].loggedIn, false);
  assert.ok(Date.now() - t1 < 4500, '/admin/balances hung on unlogged slots');

  const accounts401 = await req(`${srv.base}/admin/accounts`);
  assert.equal(accounts401.status, 401);

  const t2 = Date.now();
  const models = await req(`${srv.base}/admin/models`, headers);
  assert.equal(models.status, 200);
  assert.equal(typeof models.json.count, 'number');
  assert.ok(Array.isArray(models.json.models));
  assert.equal(models.json.count, models.json.models.length);
  const generatedAt = models.json.generatedAt;
  assert.ok(
    (typeof generatedAt === 'string' && !Number.isNaN(Date.parse(generatedAt)))
    || (typeof generatedAt === 'number' && Number.isFinite(generatedAt)),
    'generatedAt must be an ISO date string or timestamp',
  );
  assert.ok(Date.now() - t2 < 4500, '/admin/models hung on unlogged slots');

  const refresh = await req(`${srv.base}/admin/models?refresh=1`, { ...headers, timeout: 5000 });
  assert.equal(refresh.status, 200);

  const usage = await req(`${srv.base}/admin/usage?days=7`, headers);
  assert.equal(usage.status, 200);
  for (const k of USAGE_KEYS) assert.ok(Object.prototype.hasOwnProperty.call(usage.json, k), `usage missing ${k}`);
  assert.equal(usage.json.days, 7);
  assert.match(usage.json.sinceDay, /^\d{4}-\d{2}-\d{2}$/);
});

test('exit 2: /admin/* without key stays 401 (incl. new endpoints) while new endpoints work with key', async () => {
  const adminPaths = ['/admin/status', '/admin/balances', '/admin/accounts', '/admin/models', '/admin/models?refresh=1', '/admin/usage?days=7'];
  for (const p of adminPaths) {
    const rNo = await req(`${srv.base}${p}`);
    assert.equal(rNo.status, 401, `${p} without key`);
    const rWrong = await req(`${srv.base}${p}`, { headers: { 'x-api-key': 'wrong-key' } });
    assert.equal(rWrong.status, 401, `${p} with wrong key`);
  }
  for (const p of ['/admin/models', '/admin/models?refresh=1', '/admin/usage?days=7']) {
    const ok = await req(`${srv.base}${p}`, { headers: { 'x-api-key': API_KEY } });
    assert.equal(ok.status, 200, `${p} with key`);
  }
});

// ---- M1 出口标准 3 ----
test('exit 3: legacy plaintext account file migrates on first read to encrypted envelope without sessionid plaintext', async (t) => {
  const dir = mkTmp('doubao-gate-exit-vault-');
  t.after(() => rmDir(dir));
  const statePath = path.join(dir, 'doubao-auth-1.json');
  const secret = 'EXIT_SESSION_SECRET_5b1c';
  const state = {
    version: 1,
    cookies: `sessionid=${secret}; path=/`,
    savedAt: '2026-12-30T00:00:00.000Z',
    device: { deviceId: '7123456789012345', webId: '7612345678901234567', fp: 'verify_oracle' },
  };
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');

  const auth = quietAuth({ statePath });
  const cookie = await auth.resolveCookie();
  assert.ok(cookie.includes(`sessionid=${secret}`));
  assert.equal(auth.status().loggedIn, true);

  const raw = fs.readFileSync(statePath, 'utf8');
  const obj = JSON.parse(raw);
  assert.equal(obj.format, VAULT_FORMAT);
  assert.equal(typeof obj.nonce, 'string');
  assert.equal(typeof obj.ciphertext, 'string');
  assert.equal(raw.includes('sessionid='), false);
  assert.equal(raw.includes(secret), false);
  assert.equal(raw.includes('"cookies"'), false);

  const keyPath = path.join(dir, '.doubao-vault.key');
  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.statSync(keyPath).size, 32);

  const auth2 = quietAuth({ statePath });
  const cookie2 = await auth2.resolveCookie();
  assert.ok(cookie2.includes(`sessionid=${secret}`));
});

// ---- M1 出口标准 4 ----
test('exit 4: invalid /v1/messages requests (empty messages, unknown block, image block) return 400 with error.param', async () => {
  const cases = [
    { label: 'empty messages', body: { model: 'x', messages: [] }, paramRe: /^messages$/ },
    {
      label: 'unknown block',
      body: { model: 'x', messages: [{ role: 'user', content: [{ type: 'unknown_block' }] }] },
      paramRe: /^messages\./,
    },
    {
      label: 'image block',
      body: {
        model: 'x',
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }],
      },
      paramRe: /^messages\./,
      messageRe: /图片/,
    },
  ];
  for (const c of cases) {
    const r = await postMessages(c.body);
    assert.equal(r.status, 400, `${c.label} status`);
    assert.match(String(r.headers.get('content-type') || ''), /json/i, `${c.label} content-type`);
    assert.equal(r.json?.type, 'error', `${c.label} body.type`);
    assert.equal(r.json?.error?.type, 'invalid_request_error', `${c.label} error.type`);
    assert.equal(typeof r.json?.error?.message, 'string', `${c.label} error.message`);
    assert.ok(r.json.error.message.length > 0, `${c.label} error.message non-empty`);
    assert.equal(typeof r.json?.error?.param, 'string', `${c.label} error.param`);
    assert.ok(r.json.error.param.length > 0, `${c.label} error.param non-empty`);
    assert.match(r.json.error.param, c.paramRe, `${c.label} error.param`);
    assert.equal(typeof r.json?.error?.code, 'string', `${c.label} error.code`);
    if (c.messageRe) assert.match(r.json.error.message, c.messageRe);
  }
});

// ---- M1 出口标准 5 ----
test('exit 5: limits config exposed in example and defaults do not reject a single request', async () => {
  const ex = JSON.parse(fs.readFileSync(path.join(REPO, 'doubao-proxy', 'doubao-config.example.json'), 'utf8'));
  assert.equal(typeof ex.limits, 'object');
  assert.notEqual(ex.limits, null);
  for (const [k, v] of Object.entries(LIMITS_DEFAULT)) assert.equal(ex.limits[k], v, `example limits.${k}`);

  const normal = await postMessages({ model: 'x', messages: [{ role: 'user', content: 'hello' }] });
  assert.ok([200, 502].includes(normal.status), `normal single request status=${normal.status}`);
  assert.notEqual(normal.status, 400);
  assert.notEqual(normal.status, 429);
  assert.notEqual(normal.status, 503);

  const big = await postMessages({ model: 'x', messages: [{ role: 'user', content: 'x'.repeat(140000) }] }, API_KEY, 6000);
  assert.ok([200, 502].includes(big.status), `large single request status=${big.status}`);
  assert.notEqual(big.status, 400);
  assert.notEqual(big.status, 429);
  assert.notEqual(big.status, 503);
});

// ---- Global Constraints 机械守卫 ----
test('global constraint: package.json adds no dependencies and keeps test script/type module', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module');
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.ok(!pkg[k] || Object.keys(pkg[k]).length === 0, `package.json must not have ${k}`);
  }
  assert.match(String(pkg.scripts?.test || ''), /node --test "tests\/\*\.test\.mjs"/);
  const gi = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8');
  assert.match(gi, /(^|\n)\s*(?:\.doubao-vault\.key|\*\.key)\s*(\n|$)/, 'vault key must stay ignored');
});

function walkFiles(relRoot) {
  const abs = path.join(REPO, relRoot);
  const out = [];
  for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = `${relRoot}/${ent.name}`;
    if (ent.isDirectory()) out.push(...walkFiles(rel));
    else out.push(rel);
  }
  return out;
}

test('global constraint: pool side files (pool.mjs, lib/**, web/**, checkin.py, selfcheck.py, loomy-*/minimax-*) are untouched', () => {
  const actual = new Set(['pool.mjs', 'checkin.py', 'selfcheck.py', ...walkFiles('lib'), ...walkFiles('web')]);
  for (const f of fs.readdirSync(REPO)) {
    if (/^(loomy|minimax)-/.test(f) && fs.statSync(path.join(REPO, f)).isFile()) actual.add(f);
  }
  const expected = new Set(Object.keys(POOL_BASELINE_SHA256));
  assert.deepEqual([...actual].sort(), [...expected].sort(), 'no added/removed pool side files');
  for (const [rel, sha] of Object.entries(POOL_BASELINE_SHA256)) {
    if (M3_POOL_FILES.has(rel)) continue;
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, rel))).digest('hex');
    assert.equal(digest, sha, `${rel} must remain unchanged`);
  }
});

function importSpecifiersOf(src) {
  const specs = [];
  for (const re of [
    /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const m of src.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

test('global constraint: existing server.mjs and direct-auth.js import only node: builtins or relative paths', () => {
  for (const rel of ['doubao-proxy/server.mjs', 'doubao-proxy/direct-auth.js']) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    for (const spec of importSpecifiersOf(src)) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} has non-builtin import ${spec}`);
    }
  }
});

test('global constraint: new M1 modules exist and import only node: builtins or relative paths', () => {
  for (const rel of [
    'doubao-proxy/vault.mjs',
    'doubao-proxy/usage.mjs',
    'doubao-proxy/validate.mjs',
    'doubao-proxy/limits.mjs',
    'doubao-proxy/catalog.mjs',
  ]) {
    const abs = path.join(REPO, rel);
    assert.equal(fs.existsSync(abs), true, `missing module ${rel}`);
    const src = fs.readFileSync(abs, 'utf8');
    for (const spec of importSpecifiersOf(src)) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} has non-builtin import ${spec}`);
    }
  }
});

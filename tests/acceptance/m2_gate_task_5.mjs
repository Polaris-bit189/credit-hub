// Gate-Cmd: node --test tests/acceptance/m2_gate_task_5.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as validate from '../../doubao-proxy/validate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m2-task5-key';
const PACKAGE_SHA256 = '5a9410f74e838438de1de3b3fcf1b99c604fbfe98c863a912fa59133e1655574';
const M1_GATE_SHA256 = {
  'tests/acceptance/gate_exit.mjs': '0bf30d7fa3036daff9013e36444e5d41f2a8662f5ac070f5a5ff28bdcc56c5d0',
  'tests/acceptance/gate_task_1.mjs': 'ae1b3fa8abcfcee16de2ea5dde2798ab8874d05b52f8ccfd701207ba07db52e0',
  'tests/acceptance/gate_task_2.mjs': '008360b73adc47b3992d65b1bde4942b638a0f2c7126bc84010b9ac871bffdca',
  'tests/acceptance/gate_task_3.mjs': '2d0e1f0b45fe32b1faa40f572e43d3d4249f05a2773ea941642338af7cc8446a',
  'tests/acceptance/gate_task_4.mjs': '2aa84f3665f85ca58c40ff1d2a55e51f98b3c9625629ef2e48f5a6ab1438d2f1',
  'tests/acceptance/gate_task_5.mjs': 'c047a2644e807013fb6b0764e9637eb2655d2f15b89d578c5d733f6f6e651f77',
  'tests/acceptance/gate_task_6.mjs': '1ea6f0a4c179200bc668131bd214be957be10dea2d65a0f4f57c4fa2b0f333e3',
};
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

let srv;

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m2-task5-'));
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

async function req(url, { timeout = 6000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

before(async () => { srv = await startServer(); });
after(async () => { if (srv) await srv.stop(); });

test('task5: validate.mjs re-exports, validateProtocolRequest dispatch and protocolErrorBody shapes', () => {
  for (const name of [
    'validateOpenAIChatRequest', 'validateResponsesRequest', 'validateProtocolRequest', 'protocolErrorBody',
    'OPENAI_CHAT_IGNORED_PARAMS', 'RESPONSES_IGNORED_PARAMS', 'validateAnthropicMessages', 'RequestValidationError',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(validate, name), `validate.mjs missing export ${name}`);
  }
  assert.equal(Array.isArray(validate.OPENAI_CHAT_IGNORED_PARAMS), true);
  assert.equal(Array.isArray(validate.RESPONSES_IGNORED_PARAMS), true);
  assert.equal(validate.OPENAI_CHAT_IGNORED_PARAMS.includes('temperature'), true);
  assert.equal(validate.RESPONSES_IGNORED_PARAMS.includes('truncation'), true);

  const anthropicPayload = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(validate.validateProtocolRequest('anthropic', anthropicPayload), anthropicPayload);
  assert.throws(
    () => validate.validateProtocolRequest('anthropic', { model: 'm', messages: [] }),
    (e) => e instanceof validate.RequestValidationError && e.param === 'messages',
  );
  const chatPayload = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(validate.validateProtocolRequest('openai-chat', chatPayload), chatPayload);
  assert.throws(
    () => validate.validateProtocolRequest('openai-chat', { model: 'm', messages: [{ role: 'user', content: 'hi' }], foo: 1 }),
    (e) => e instanceof validate.RequestValidationError && e.param === 'foo' && e.code === 'unsupported_parameter',
  );
  const respPayload = { model: 'm', input: 'hi' };
  assert.equal(validate.validateProtocolRequest('openai-responses', respPayload), respPayload);
  assert.throws(
    () => validate.validateProtocolRequest('openai-responses', { model: 'm', input: 'hi', foo: 1 }),
    (e) => e instanceof validate.RequestValidationError && e.param === 'foo' && e.code === 'unsupported_parameter',
  );
  assert.throws(() => validate.validateProtocolRequest('bogus', {}), (e) => e instanceof Error && /未知协议/.test(e.message));

  const a400 = validate.protocolErrorBody('anthropic', 400, { message: 'bad' });
  assert.deepEqual(a400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } });
  assert.equal(validate.protocolErrorBody('anthropic', 401, { message: 'x' }).error.type, 'authentication_error');
  assert.equal(validate.protocolErrorBody('anthropic', 404, { message: 'x' }).error.type, 'not_found_error');
  assert.equal(validate.protocolErrorBody('anthropic', 500, { message: 'x' }).error.type, 'api_error');
  assert.equal(validate.protocolErrorBody('anthropic', 400).error.message, 'error');
  const aFull = validate.protocolErrorBody('anthropic', 400, { message: 'bad', type: 'invalid_request_error', code: 'c1', param: 'p1' });
  assert.equal(aFull.error.code, 'c1');
  assert.equal(aFull.error.param, 'p1');
  assert.equal(Object.prototype.hasOwnProperty.call(validate.protocolErrorBody('anthropic', 400, { message: 'bad' }).error, 'code'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(validate.protocolErrorBody('anthropic', 400, { message: 'bad' }).error, 'param'), false);

  for (const proto of ['openai-chat', 'openai-responses']) {
    assert.deepEqual(validate.protocolErrorBody(proto, 400, { message: 'bad' }), {
      error: { message: 'bad', type: 'invalid_request_error', param: null, code: null },
    });
    const unauth = validate.protocolErrorBody(proto, 401, { message: 'no auth' });
    assert.equal(unauth.error.type, 'invalid_request_error');
    assert.equal(unauth.error.param, null);
    assert.equal(unauth.error.code, null);
    const full = validate.protocolErrorBody(proto, 400, { message: 'bad', type: 'invalid_request_error', code: 'c1', param: 'p1' });
    assert.deepEqual(full, { error: { message: 'bad', type: 'invalid_request_error', param: 'p1', code: 'c1' } });
  }
});

test('task5 seam: /v1/models/{id} retrieve auth/hit/display_name/404 and GET /v1/models remains unauthenticated', async () => {
  const list = await req(`${srv.base}/v1/models`, { timeout: 5000 });
  assert.equal(list.status, 200);
  assert.equal(list.json?.object, 'list');
  assert.equal(list.json?.has_more, false);
  const first = list.json.data[0];
  assert.ok(first && typeof first.id === 'string');

  const noKey = await req(`${srv.base}/v1/models/${encodeURIComponent(first.id)}`);
  assert.equal(noKey.status, 401);
  assert.equal(noKey.json?.error?.type, 'invalid_request_error');
  assert.equal(noKey.json?.error?.code, 'invalid_api_key');
  assert.equal(noKey.json?.error?.param, null);
  assert.equal(typeof noKey.json?.error?.message, 'string');

  const hit = await req(`${srv.base}/v1/models/${encodeURIComponent(first.id)}`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(hit.status, 200);
  assert.equal(hit.json.id, first.id);
  assert.equal(hit.json.object, 'model');
  assert.equal(hit.json.display_name, first.display_name);
  assert.equal(hit.json.created, 0);
  assert.equal(hit.json.owned_by, 'doubao');

  const byName = await req(`${srv.base}/v1/models/${encodeURIComponent(first.display_name)}`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(byName.status, 200);
  assert.equal(byName.json.id, first.id);

  const miss = await req(`${srv.base}/v1/models/${encodeURIComponent('__no_such_model__')}`, { headers: { 'x-api-key': API_KEY } });
  assert.equal(miss.status, 404);
  assert.equal(miss.json?.error?.type, 'invalid_request_error');
  assert.equal(miss.json?.error?.code, 'model_not_found');
  assert.equal(miss.json?.error?.param, 'model');
  assert.equal(typeof miss.json?.error?.message, 'string');
});

test('task5 seam: unified OpenAI 401/400 shapes on new endpoints and unchanged Anthropic /v1/messages errors', async () => {
  const cases = [
    ['POST', '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }] }],
    ['POST', '/v1/responses', { model: 'm', input: 'hi' }],
    ['POST', '/v1/responses/compact', { model: 'm', input: 'hi' }],
    ['GET', '/v1/responses/resp_x', null],
    ['GET', '/v1/models/auto', null],
  ];
  for (const [method, p, body] of cases) {
    for (const key of [null, 'wrong-key']) {
      const r = await req(`${srv.base}${p}`, {
        method,
        headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { 'x-api-key': key } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, 401, `${method} ${p} key=${key}`);
      assert.equal(r.json?.type, undefined, `${p} 401 is OpenAI shape`);
      for (const k of ['message', 'type', 'param', 'code']) {
        assert.equal(Object.prototype.hasOwnProperty.call(r.json?.error || {}, k), true, `${p} 401 missing error.${k}`);
      }
      assert.equal(r.json.error.type, 'invalid_request_error');
      assert.equal(r.json.error.code, 'invalid_api_key');
      assert.equal(r.json.error.param, null);
    }
  }

  const msgNoKey = await req(`${srv.base}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [] }),
  });
  assert.equal(msgNoKey.status, 401);
  assert.equal(msgNoKey.json?.type, 'error');
  assert.equal(msgNoKey.json?.error?.type, 'authentication_error');
  assert.equal(typeof msgNoKey.json?.error?.message, 'string');

  const msgBad = await req(`${srv.base}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
    body: JSON.stringify({ model: 'm', messages: [] }),
  });
  assert.equal(msgBad.status, 400);
  assert.equal(msgBad.json?.type, 'error');
  assert.equal(msgBad.json?.error?.type, 'invalid_request_error');
  assert.equal(msgBad.json?.error?.param, 'messages');
  assert.equal(typeof msgBad.json?.error?.code, 'string');

  for (const [p, body] of [
    ['/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], bad_param: 1 }],
    ['/v1/responses', { model: 'm', input: 'hi', bad_param: 1 }],
  ]) {
    const r = await req(`${srv.base}${p}`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': API_KEY },
      body: JSON.stringify(body),
    });
    assert.equal(r.status, 400, `${p} unknown field`);
    assert.equal(r.json?.type, undefined, `${p} 400 OpenAI shape`);
    for (const k of ['message', 'type', 'param', 'code']) {
      assert.equal(Object.prototype.hasOwnProperty.call(r.json?.error || {}, k), true, `${p} 400 missing error.${k}`);
    }
    assert.equal(r.json.error.type, 'invalid_request_error');
    assert.equal(r.json.error.param, 'bad_param');
    assert.equal(r.json.error.code, 'unsupported_parameter');
  }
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

test('task5 global constraint: package.json zero diff/no deps, pool files untouched, M1 gates frozen, M2 modules import hygiene', () => {
  const pkgRaw = fs.readFileSync(path.join(REPO, 'package.json'));
  assert.equal(crypto.createHash('sha256').update(pkgRaw).digest('hex'), PACKAGE_SHA256, 'package.json must stay unchanged (zero deps diff)');
  const pkg = JSON.parse(pkgRaw.toString('utf8'));
  assert.equal(pkg.type, 'module');
  assert.match(String(pkg.scripts?.test || ''), /node --test "tests\/\*\.test\.mjs"/);
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.ok(!pkg[k] || Object.keys(pkg[k]).length === 0, `package.json must not have ${k}`);
  }

  const actual = new Set(['pool.mjs', 'checkin.py', 'selfcheck.py', ...walkFiles('lib'), ...walkFiles('web')]);
  for (const f of fs.readdirSync(REPO)) {
    if (/^(loomy|minimax)-/.test(f) && fs.statSync(path.join(REPO, f)).isFile()) actual.add(f);
  }
  assert.deepEqual([...actual].sort(), [...Object.keys(POOL_BASELINE_SHA256)].sort(), 'no added/removed pool side files');
  for (const [rel, sha] of Object.entries(POOL_BASELINE_SHA256)) {
    if (M3_POOL_FILES.has(rel)) continue;
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, rel))).digest('hex');
    assert.equal(digest, sha, `${rel} must remain unchanged`);
  }
  for (const [rel, sha] of Object.entries(M1_GATE_SHA256)) {
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, rel))).digest('hex');
    assert.equal(digest, sha, `${rel} is frozen and must remain unchanged`);
  }

  const modules = [
    'doubao-proxy/core/request.mjs',
    'doubao-proxy/core/openai-chat.mjs',
    'doubao-proxy/core/responses.mjs',
    'doubao-proxy/core/capture.mjs',
    'doubao-proxy/responses-store.mjs',
    'doubao-proxy/messages-format.mjs',
    'doubao-proxy/validate.mjs',
  ];
  for (const rel of modules) {
    const abs = path.join(REPO, rel);
    assert.equal(fs.existsSync(abs), true, `missing module ${rel}`);
    for (const spec of importSpecifiersOf(fs.readFileSync(abs, 'utf8'))) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} has non-builtin import ${spec}`);
      assert.equal(/direct-api|direct-auth|acp-/i.test(spec), false, `${rel} must not import channel module ${spec}`);
    }
  }
  for (const rel of [
    'doubao-proxy/vault.mjs', 'doubao-proxy/usage.mjs', 'doubao-proxy/limits.mjs', 'doubao-proxy/catalog.mjs',
  ]) {
    const src = fs.readFileSync(path.join(REPO, rel), 'utf8');
    for (const spec of importSpecifiersOf(src)) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} non-builtin import ${spec}`);
    }
  }
});

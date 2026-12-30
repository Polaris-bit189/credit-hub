// Gate-Cmd: node --test tests/acceptance/m3_gate_task_5.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const PACKAGE_SHA256 = '5a9410f74e838438de1de3b3fcf1b99c604fbfe98c863a912fa59133e1655574';
const LIMITS_DEFAULT = { perSlotConcurrency: 2, queueTimeoutMs: 120000, largeRequestBytes: 131072, largeRequestBudget: 6, largeRequestWindowMs: 120000 };
const M3_POOL_FILES = new Set(['lib/selfcheck.mjs', 'lib/ui-data.mjs']);
const M1_GATE_SHA256 = {
  'tests/acceptance/gate_exit.mjs': '0bf30d7fa3036daff9013e36444e5d41f2a8662f5ac070f5a5ff28bdcc56c5d0',
  'tests/acceptance/gate_task_1.mjs': 'ae1b3fa8abcfcee16de2ea5dde2798ab8874d05b52f8ccfd701207ba07db52e0',
  'tests/acceptance/gate_task_2.mjs': '008360b73adc47b3992d65b1bde4942b638a0f2c7126bc84010b9ac871bffdca',
  'tests/acceptance/gate_task_3.mjs': '2d0e1f0b45fe32b1faa40f572e43d3d4249f05a2773ea941642338af7cc8446a',
  'tests/acceptance/gate_task_4.mjs': '2aa84f3665f85ca58c40ff1d2a55e51f98b3c9625629ef2e48f5a6ab1438d2f1',
  'tests/acceptance/gate_task_5.mjs': 'c047a2644e807013fb6b0764e9637eb2655d2f15b89d578c5d733f6f6e651f77',
  'tests/acceptance/gate_task_6.mjs': '1ea6f0a4c179200bc668131bd214be957be10dea2d65a0f4f57c4fa2b0f333e3',
};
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

test('task5: config example adds M3 fields while preserving existing defaults; README documents M3', () => {
  const ex = JSON.parse(fs.readFileSync(path.join(REPO, 'doubao-proxy', 'doubao-config.example.json'), 'utf8'));
  assert.equal(ex.quotaTimeoutMs, 20000);
  assert.equal(ex.checkinTimeoutMs, 200000);
  assert.equal(ex.benefits?.enabled, false);
  assert.equal(ex.listen, '127.0.0.1:8791');
  assert.equal(ex.apiKey, 'doubao-local-key');
  assert.equal(ex.slots, 3);
  assert.equal(ex.chatTools, 'expert');
  assert.equal(ex.chatTimeoutMs, 300000);
  assert.deepEqual(ex.limits, LIMITS_DEFAULT);

  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8');
  assert.match(readme, /M3/);
  assert.match(readme, /图片/);
  for (const needle of ['/admin/quota', '/admin/checkin', '/admin/benefits', 'usage', 'catalog']) {
    assert.ok(readme.includes(needle), `README missing ${needle}`);
  }
});

test('task5: checkin.mjs honors DOUBAO_PROXY_DATA/CONFIG isolation and reports no_login without touching host state', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m3-checkin-'));
  try {
    const cfgPath = path.join(dir, 'doubao-config.json');
    fs.writeFileSync(cfgPath, JSON.stringify({ listen: '127.0.0.1:1', apiKey: 'k', slots: 3 }), 'utf8');
    const env = { ...process.env, DOUBAO_PROXY_DATA: dir, DOUBAO_PROXY_CONFIG: cfgPath };
    delete env.DOUBAO_SLOTS;
    const res = spawnSync(process.execPath, [path.join(REPO, 'doubao-proxy', 'checkin.mjs'), '--dry-run'], {
      cwd: REPO, env, encoding: 'utf8', timeout: 15000, windowsHide: true,
    });
    assert.equal(res.status, 0, `checkin.mjs failed status=${res.status} stderr=${res.stderr}`);
    const lines = String(res.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    assert.ok(lines.length >= 1, 'checkin.mjs prints JSON line');
    const out = JSON.parse(lines[lines.length - 1]);
    assert.equal(typeof out.at, 'string');
    assert.ok(Array.isArray(out.slots));
    assert.equal(out.slots.length, 3, 'slots count comes from DOUBAO_PROXY_CONFIG');
    for (const s of out.slots) {
      assert.equal(s.ok, false);
      assert.equal(s.state, 'no_login');
      assert.equal(typeof s.message, 'string');
    }
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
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

test('task5: package.json zero deps, pool files frozen except M3 pool files, M1 gates frozen', () => {
  const pkgRaw = fs.readFileSync(path.join(REPO, 'package.json'));
  assert.equal(crypto.createHash('sha256').update(pkgRaw).digest('hex'), PACKAGE_SHA256, 'package.json must stay unchanged');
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
  for (const rel of M3_POOL_FILES) {
    assert.equal(fs.existsSync(path.join(REPO, rel)), true, `missing ${rel}`);
  }
  for (const [rel, sha] of Object.entries(M1_GATE_SHA256)) {
    const digest = crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO, rel))).digest('hex');
    assert.equal(digest, sha, `${rel} is frozen and must remain unchanged`);
  }
});

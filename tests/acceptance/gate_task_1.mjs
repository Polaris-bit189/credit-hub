// Gate-Cmd: node --test tests/acceptance/gate_task_1.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VAULT_FORMAT,
  KEY_BYTES,
  NONCE_BYTES,
  isEncryptedDocument,
  vaultKeyPathFor,
  encryptDocument,
  decryptDocument,
  writeJsonAtomicSync,
  readJsonMaybeEncryptedSync,
} from '../../doubao-proxy/vault.mjs';
import { createDirectAuth } from '../../doubao-proxy/direct-auth.js';

function mkTmp(t, prefix = 'doubao-gate-task1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });
  return dir;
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

function tmpFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isFile() && /\.tmp$/i.test(d.name)).map((d) => d.name);
}

test('vault constants and envelope detection/derived key path', () => {
  assert.equal(VAULT_FORMAT, 'doubao-auth-vault/aes256gcm/v1');
  assert.equal(KEY_BYTES, 32);
  assert.equal(NONCE_BYTES, 12);
  const statePath = path.join(os.tmpdir(), 'some-dir', 'doubao-auth-2.json');
  assert.equal(path.resolve(vaultKeyPathFor(statePath)), path.resolve(path.dirname(statePath), '.doubao-vault.key'));

  assert.equal(isEncryptedDocument(null), false);
  assert.equal(isEncryptedDocument(undefined), false);
  assert.equal(isEncryptedDocument({}), false);
  assert.equal(isEncryptedDocument({ cookies: 'sessionid=x' }), false);
  assert.equal(isEncryptedDocument({ format: 'other', nonce: 'a', ciphertext: 'b' }), false);
});

test('encryptDocument/decryptDocument roundtrip, key creation, base64 envelope and no plaintext', (t) => {
  const dir = mkTmp(t);
  const statePath = path.join(dir, 'doubao-auth-1.json');
  const keyPath = vaultKeyPathFor(statePath);
  const doc = {
    version: 1,
    cookies: 'sessionid=VAULT_SECRET_ONE; other=value',
    savedAt: '2026-12-30T00:00:00.000Z',
    device: { deviceId: '7123456789012345', webId: '7612345678901234567', fp: 'verify_x' },
  };

  const env = encryptDocument(doc, keyPath);
  assert.equal(env.format, VAULT_FORMAT);
  assert.equal(typeof env.nonce, 'string');
  assert.equal(typeof env.ciphertext, 'string');
  assert.equal(Buffer.from(env.nonce, 'base64').length, NONCE_BYTES);
  assert.ok(Buffer.from(env.ciphertext, 'base64').length >= 16);
  assert.equal(isEncryptedDocument(env), true);
  const serialized = JSON.stringify(env);
  assert.equal(serialized.includes('sessionid'), false);
  assert.equal(serialized.includes('VAULT_SECRET_ONE'), false);

  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.statSync(keyPath).size, KEY_BYTES);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }
  assert.deepEqual(tmpFiles(dir), []);

  assert.deepEqual(decryptDocument(env, keyPath), doc);
  assert.deepEqual(decryptDocument({ plain: true }, keyPath), { plain: true });
});

test('decryptDocument fails with documented error codes on tamper or missing key', (t) => {
  const dir = mkTmp(t);
  const keyPath = path.join(dir, '.doubao-vault.key');
  const env = encryptDocument({ cookies: 'sessionid=TAMPER_SECRET' }, keyPath);

  const tamperedBytes = Buffer.from(env.ciphertext, 'base64');
  tamperedBytes[0] ^= 0xff;
  const tampered = { ...env, ciphertext: tamperedBytes.toString('base64') };
  assert.throws(
    () => decryptDocument(tampered, keyPath),
    (e) => e instanceof Error && ['VAULT_DECRYPT_FAILED', 'VAULT_KEY_MISSING'].includes(e.code),
  );

  const missingKey = path.join(dir, 'does-not-exist.key');
  assert.throws(
    () => decryptDocument(env, missingKey),
    (e) => e instanceof Error && ['VAULT_KEY_MISSING', 'VAULT_DECRYPT_FAILED'].includes(e.code),
  );
});

test('writeJsonAtomicSync creates parents atomically with 0600 mode', (t) => {
  const dir = mkTmp(t);
  const file = path.join(dir, 'nested', 'deeper', 'state.json');
  const doc = { hello: '原子写入', n: 1 };
  writeJsonAtomicSync(file, doc, { mode: 0o600 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), doc);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test('readJsonMaybeEncryptedSync handles missing/corrupt/plain migration and migrate:false', (t) => {
  const dir = mkTmp(t);

  assert.equal(readJsonMaybeEncryptedSync(path.join(dir, 'missing.json')), undefined);
  const corrupt = path.join(dir, 'corrupt.json');
  fs.writeFileSync(corrupt, '{not json', 'utf8');
  assert.equal(readJsonMaybeEncryptedSync(corrupt), undefined);

  const plainDoc = { version: 1, cookies: 'sessionid=MIGRATE_SECRET_2' };
  const plain = path.join(dir, 'doubao-auth-1.json');
  fs.writeFileSync(plain, JSON.stringify(plainDoc), 'utf8');
  assert.deepEqual(readJsonMaybeEncryptedSync(plain), plainDoc);
  const migratedRaw = JSON.parse(fs.readFileSync(plain, 'utf8'));
  assert.equal(migratedRaw.format, VAULT_FORMAT);
  assert.equal(typeof migratedRaw.nonce, 'string');
  assert.equal(typeof migratedRaw.ciphertext, 'string');
  assert.equal(fs.readFileSync(plain, 'utf8').includes('MIGRATE_SECRET_2'), false);
  assert.equal(fs.existsSync(vaultKeyPathFor(plain)), true);
  assert.equal(fs.statSync(vaultKeyPathFor(plain)).size, KEY_BYTES);
  assert.deepEqual(readJsonMaybeEncryptedSync(plain), plainDoc);

  const plainNoMigrate = path.join(dir, 'legacy.json');
  const legacyDoc = { version: 1, cookies: 'sessionid=KEEP_PLAIN' };
  fs.writeFileSync(plainNoMigrate, JSON.stringify(legacyDoc), 'utf8');
  assert.deepEqual(readJsonMaybeEncryptedSync(plainNoMigrate, { migrate: false }), legacyDoc);
  assert.equal(fs.readFileSync(plainNoMigrate, 'utf8').includes('KEEP_PLAIN'), true);
});

test('direct-auth transparently migrates legacy plaintext state file to encrypted vault', async (t) => {
  const dir = mkTmp(t);
  const statePath = path.join(dir, 'doubao-auth-1.json');
  const secret = 'LEGACY_SESSION_SECRET_9f3a';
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
  const st = auth.status();
  assert.equal(st.loggedIn, true);
  assert.equal(JSON.stringify(st).includes(secret), false);

  const raw = fs.readFileSync(statePath, 'utf8');
  const rawObj = JSON.parse(raw);
  assert.equal(rawObj.format, VAULT_FORMAT);
  assert.equal(typeof rawObj.nonce, 'string');
  assert.equal(typeof rawObj.ciphertext, 'string');
  assert.equal(raw.includes('sessionid='), false);
  assert.equal(raw.includes(secret), false);
  const keyPath = vaultKeyPathFor(statePath);
  assert.equal(fs.existsSync(keyPath), true);
  assert.equal(fs.statSync(keyPath).size, KEY_BYTES);
  assert.deepEqual(tmpFiles(dir), []);

  const auth2 = quietAuth({ statePath });
  const cookie2 = await auth2.resolveCookie();
  assert.ok(cookie2.includes(`sessionid=${secret}`));
  assert.equal(auth2.status().loggedIn, true);
});

test('direct-auth device persistence writes encrypted envelope and reads back transparently', async (t) => {
  const dir = mkTmp(t);
  const statePath = path.join(dir, 'doubao-auth-1.json');

  const auth = quietAuth({ statePath });
  const d1 = auth.deviceParams();
  assert.match(d1.deviceId, /^7\d{15}$/);
  assert.match(d1.webId, /^76\d{17}$/);
  assert.equal(typeof d1.fp, 'string');
  assert.equal(fs.existsSync(statePath), true);

  const raw = fs.readFileSync(statePath, 'utf8');
  const rawObj = JSON.parse(raw);
  assert.equal(rawObj.format, VAULT_FORMAT);
  assert.equal(typeof rawObj.nonce, 'string');
  assert.equal(typeof rawObj.ciphertext, 'string');
  assert.equal(raw.includes(d1.deviceId), false);

  const auth2 = quietAuth({ statePath });
  const d2 = auth2.deviceParams();
  assert.equal(d2.deviceId, d1.deviceId);
  assert.equal(d2.webId, d1.webId);
  assert.equal(d2.fp, d1.fp);
  assert.deepEqual(tmpFiles(dir), []);
});

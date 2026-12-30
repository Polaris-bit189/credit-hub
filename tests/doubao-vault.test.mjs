import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  VAULT_FORMAT, KEY_BYTES, isEncryptedDocument, encryptDocument, decryptDocument,
  readJsonMaybeEncryptedSync, vaultKeyPathFor,
} from '../doubao-proxy/vault.mjs';
import { createDirectAuth } from '../doubao-proxy/direct-auth.js';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-vault-test-'));
}

test('vault: 加解密往返，密文不含明文，密钥 32 字节', () => {
  const dir = tmpDir();
  try {
    const keyPath = vaultKeyPathFor(path.join(dir, 'doubao-auth-1.json'));
    assert.equal(keyPath, path.join(dir, '.doubao-vault.key'));
    const doc = { version: 1, cookies: 'sessionid=secret-cookie; passport_csrf_token=t', device: { deviceId: '7123456789012345', webId: '7612345678901234567' } };
    const env = encryptDocument(doc, keyPath);
    assert.equal(env.format, VAULT_FORMAT);
    assert.equal(isEncryptedDocument(env), true);
    assert.equal(JSON.stringify(env).includes('secret-cookie'), false);
    assert.equal(fs.statSync(keyPath).size, KEY_BYTES);
    assert.deepEqual(decryptDocument(env, keyPath), doc);
    assert.deepEqual(decryptDocument({ plain: true }, keyPath), { plain: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('vault: 密文篡改或换密钥 → 抛错（VAULT_DECRYPT_FAILED）', () => {
  const dir = tmpDir();
  try {
    const keyPath = path.join(dir, '.doubao-vault.key');
    const otherKeyPath = path.join(dir, 'other', '.doubao-vault.key');
    const env = encryptDocument({ cookies: 'sessionid=x' }, keyPath);
    const raw = Buffer.from(env.ciphertext, 'base64');
    raw[0] ^= 0xff;
    assert.throws(
      () => decryptDocument({ ...env, ciphertext: raw.toString('base64') }, keyPath),
      (e) => e.code === 'VAULT_DECRYPT_FAILED',
    );
    const env2 = encryptDocument({ cookies: 'sessionid=y' }, keyPath);
    encryptDocument({ cookies: 'sessionid=z' }, otherKeyPath);
    assert.throws(() => decryptDocument(env2, otherKeyPath), (e) => e.code === 'VAULT_DECRYPT_FAILED');
    const missingKey = path.join(dir, 'nokey', '.doubao-vault.key');
    assert.throws(() => decryptDocument(env2, missingKey), (e) => e.code === 'VAULT_KEY_MISSING');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('vault: 旧明文账号文件读取时自动加密迁移，direct-auth 仍识别登录态', () => {
  const dir = tmpDir();
  try {
    const statePath = path.join(dir, 'doubao-auth-1.json');
    const plain = { version: 1, cookies: 'sessionid=abc; passport_csrf_token=t', savedAt: '2026-12-30T00:00:00.000Z' };
    fs.writeFileSync(statePath, JSON.stringify(plain), 'utf8');
    const doc = readJsonMaybeEncryptedSync(statePath);
    assert.deepEqual(doc, plain);
    const after = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.equal(after.format, VAULT_FORMAT);
    assert.equal(JSON.stringify(after).includes('sessionid=abc'), false);
    assert.deepEqual(readJsonMaybeEncryptedSync(statePath), plain);

    const auth = createDirectAuth({
      statePath,
      discoverCookie: async () => undefined,
      loadCliSession: () => undefined,
      queryCliDevice: () => undefined,
    });
    assert.equal(auth.status().loggedIn, true);
    assert.equal(auth.status().source, '直连登录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

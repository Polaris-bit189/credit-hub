/**
 * 豆包账号凭证金库：AES-256-GCM 加密落盘 + 旧明文文件透明迁移。
 *
 * 信封格式：{ format: VAULT_FORMAT, nonce: base64(12B), ciphertext: base64(密文 || 16B tag) }
 * AAD 绑定 format 字符串；密钥为同目录 `.doubao-vault.key`（32 字节随机，0600，首次写时创建）。
 * 读取旧明文文件成功时自动原地加密迁移（失败仅忽略迁移，不影响读取结果）。
 */
import crypto from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const VAULT_FORMAT = 'doubao-auth-vault/aes256gcm/v1';
export const KEY_BYTES = 32;
export const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_FILE = '.doubao-vault.key';

/** 账号态文件对应的密钥路径：与账号文件同目录固定名 `.doubao-vault.key`。 */
export function vaultKeyPathFor(statePath) {
  return join(dirname(statePath), KEY_FILE);
}

export function isEncryptedDocument(doc) {
  return !!doc && typeof doc === 'object' && !Array.isArray(doc) && doc.format === VAULT_FORMAT;
}

function vaultError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 读取或（create=true 时）原子创建 32 字节密钥。 */
function loadKey(keyPath, { create = false } = {}) {
  try {
    const key = readFileSync(keyPath);
    if (key.length !== KEY_BYTES) {
      throw vaultError('VAULT_KEY_INVALID', `豆包凭证金库密钥长度异常（${key.length} 字节），期望 ${KEY_BYTES}；账号文件未修改`);
    }
    return key;
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    if (!create) {
      throw vaultError('VAULT_KEY_MISSING', '豆包凭证金库密钥缺失（.doubao-vault.key），无法解密账号文件；请恢复密钥文件或重新扫码登录');
    }
    mkdirSync(dirname(keyPath), { recursive: true });
    const key = crypto.randomBytes(KEY_BYTES);
    try {
      const fd = openSync(keyPath, 'wx', 0o600);
      try { writeSync(fd, key); } finally { closeSync(fd); }
      try { chmodSync(keyPath, 0o600); } catch { /* Windows 可能受限 */ }
    } catch (error2) {
      if (error2?.code !== 'EEXIST') throw error2;
    }
    const existing = readFileSync(keyPath);
    if (existing.length !== KEY_BYTES) {
      throw vaultError('VAULT_KEY_INVALID', '豆包凭证金库密钥长度异常，账号文件未修改');
    }
    return existing;
  }
}

/** 把 JSON 对象加密为可落盘信封。 */
export function encryptDocument(document, keyPath) {
  const key = loadKey(keyPath, { create: true });
  const nonce = crypto.randomBytes(NONCE_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(VAULT_FORMAT, 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(document), 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    format: VAULT_FORMAT,
    nonce: nonce.toString('base64'),
    ciphertext: Buffer.concat([ciphertext, tag]).toString('base64'),
  };
}

/** 解密信封；非信封原样返回；认证失败抛 VAULT_DECRYPT_FAILED。 */
export function decryptDocument(envelope, keyPath) {
  if (!isEncryptedDocument(envelope)) return envelope;
  const key = loadKey(keyPath);
  try {
    const raw = Buffer.from(String(envelope.ciphertext ?? ''), 'base64');
    const nonce = Buffer.from(String(envelope.nonce ?? ''), 'base64');
    if (nonce.length !== NONCE_BYTES || raw.length <= TAG_BYTES) throw new Error('envelope length');
    const data = raw.subarray(0, raw.length - TAG_BYTES);
    const tag = raw.subarray(raw.length - TAG_BYTES);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAAD(Buffer.from(VAULT_FORMAT, 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(plaintext);
  } catch (error) {
    if (error?.code === 'VAULT_KEY_MISSING' || error?.code === 'VAULT_KEY_INVALID') throw error;
    throw vaultError('VAULT_DECRYPT_FAILED', '豆包账号加密文件校验失败（密钥不匹配或文件损坏），账号文件保留未修改');
  }
}

/** 同步原子写 JSON（tmp + rename），默认 mode 0600。 */
export function writeJsonAtomicSync(filePath, document, { mode = 0o600 } = {}) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(document, null, 2), { encoding: 'utf8', mode });
  renameSync(tmp, filePath);
  try { chmodSync(filePath, mode); } catch { /* Windows 可能受限 */ }
}

/**
 * 读取 JSON 文件（明文或加密信封）。文件缺失/JSON 损坏返回 undefined。
 * 明文文件在 migrate !== false 时尝试原地加密迁移；解密失败会抛出（带 code）。
 */
export function readJsonMaybeEncryptedSync(filePath, { keyPath = vaultKeyPathFor(filePath), migrate = true } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  if (isEncryptedDocument(parsed)) {
    return decryptDocument(parsed, keyPath);
  }
  if (migrate) {
    try { writeJsonAtomicSync(filePath, encryptDocument(parsed, keyPath)); } catch { /* 迁移失败不影响本次读取 */ }
  }
  return parsed;
}

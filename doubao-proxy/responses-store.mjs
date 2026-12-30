/**
 * Responses 内存缓存：默认 store:true 时缓存响应/历史/输入项，供 previous_response_id、
 * GET/DELETE /v1/responses/{id}、GET /v1/responses/{id}/input_items 使用。
 * 约束：TTL 1 小时 / 最多 128 条 / 合计 64 MiB；超出条数/字节按 LRU 淘汰。
 * T4 在本文件追加 AES-256-GCM 回放令牌（response-replay.key）。
 */
import crypto, { createHash } from 'node:crypto';
import { chmodSync, closeSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const RESPONSE_STORE_DEFAULTS = Object.freeze({ ttlMs: 3600 * 1000, maxEntries: 128, maxBytes: 64 * 1024 * 1024 });
export const REPLAY_TTL_MS = 24 * 3600 * 1000;
export const REPLAY_KEY_FILE = 'response-replay.key';
const REPLAY_KEY_BYTES = 32;
const REPLAY_FORMAT = 'doubao-replay/aes256gcm/v1';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

export class ResponseStoreError extends Error {
  constructor(message, { code = 'response_not_found', status = 404 } = {}) {
    super(message);
    this.name = 'ResponseStoreError';
    this.code = code;
    this.status = status;
  }
}

export function responseOwner(apiKey) {
  return createHash('sha256').update(String(apiKey || '')).digest('hex');
}

function replayKeyError(message) {
  return new ResponseStoreError(message, { code: 'invalid_replay_token', status: 400 });
}

function loadReplayKey(keyPath, { create = false } = {}) {
  try {
    const key = readFileSync(keyPath);
    if (key.length !== REPLAY_KEY_BYTES) throw replayKeyError(`回放密钥长度异常（${key.length} 字节）`);
    return key;
  } catch (error) {
    if (error instanceof ResponseStoreError) throw error;
    if (error?.code !== 'ENOENT') throw error;
    if (!create) throw replayKeyError('回放密钥缺失（response-replay.key），无法解密回放令牌');
    mkdirSync(dirname(keyPath), { recursive: true });
    const key = crypto.randomBytes(REPLAY_KEY_BYTES);
    try {
      const fd = openSync(keyPath, 'wx', 0o600);
      try { writeSync(fd, key); } finally { closeSync(fd); }
      try { chmodSync(keyPath, 0o600); } catch { /* Windows 可能受限 */ }
    } catch (error2) {
      if (error2?.code !== 'EEXIST') throw error2;
    }
    const existing = readFileSync(keyPath);
    if (existing.length !== REPLAY_KEY_BYTES) throw replayKeyError('回放密钥长度异常');
    return existing;
  }
}

export function createResponseStore({ now = () => Date.now(), ttlMs = RESPONSE_STORE_DEFAULTS.ttlMs, maxEntries = RESPONSE_STORE_DEFAULTS.maxEntries, maxBytes = RESPONSE_STORE_DEFAULTS.maxBytes, dataDir = '.', keyPath = join(dataDir, REPLAY_KEY_FILE), replayTtlMs = REPLAY_TTL_MS } = {}) {
  const records = new Map();
  let total = 0;

  function drop(id) {
    const rec = records.get(id);
    if (!rec) return;
    records.delete(id);
    total -= rec.bytes;
  }
  function expire() {
    const cutoff = now() - ttlMs;
    for (const [id, rec] of records) {
      if (rec.at <= cutoff) drop(id);
    }
  }
  function put(owner, response, { history = [], inputItems = [] } = {}) {
    const id = response && response.id;
    if (!id) return false;
    let body;
    try { body = JSON.stringify({ response, history, input_items: inputItems }); } catch { return false; }
    const bytes = Buffer.byteLength(body, 'utf8');
    if (bytes > maxBytes) return false;
    expire();
    if (records.has(id)) drop(id);
    while (records.size > 0 && (records.size >= maxEntries || total + bytes > maxBytes)) {
      drop(records.keys().next().value);
    }
    records.set(id, { at: now(), owner: String(owner || ''), bytes, body });
    total += bytes;
    return true;
  }
  function get(owner, id) {
    expire();
    const rec = records.get(id);
    if (!rec || rec.owner !== String(owner || '')) {
      throw new ResponseStoreError('Response is unavailable, expired, or belongs to another API Key.');
    }
    records.delete(id);
    records.set(id, rec); // LRU touch
    const data = JSON.parse(rec.body);
    return { response: data.response, history: data.history || [], inputItems: data.input_items || [] };
  }
  function del(owner, id) {
    get(owner, id);
    drop(id);
  }
  function stats() {
    expire();
    return { entries: records.size, bytes: total };
  }
  function encode(owner, model, messages, { kind = 'reasoning', ttlMs: tokenTtlMs = replayTtlMs } = {}) {
    const payload = { v: 1, kind, owner: String(owner || ''), model: String(model || ''), exp: now() + tokenTtlMs, messages };
    let raw;
    try { raw = Buffer.from(JSON.stringify(payload), 'utf8'); } catch { throw replayKeyError('Replay context could not be serialized.'); }
    if (raw.length > 32 * 1024 * 1024) throw replayKeyError('Replay context exceeds the supported size.');
    const key = loadReplayKey(keyPath, { create: true });
    const nonce = crypto.randomBytes(NONCE_BYTES);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from(REPLAY_FORMAT, 'utf8'));
    const ct = Buffer.concat([cipher.update(raw), cipher.final(), cipher.getAuthTag()]);
    return Buffer.from(JSON.stringify({ format: REPLAY_FORMAT, nonce: nonce.toString('base64'), ciphertext: ct.toString('base64') }), 'utf8').toString('base64url');
  }
  function decode(owner, model, item) {
    const token = item?.encrypted_content;
    const kind = item?.type;
    if (typeof token !== 'string' || token.length > 44 * 1024 * 1024 || !['reasoning', 'compaction'].includes(kind)) {
      throw replayKeyError('Unsupported replay envelope.');
    }
    try {
      const env = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
      if (!env || env.format !== REPLAY_FORMAT) throw new Error('format');
      const key = loadReplayKey(keyPath, { create: false });
      const nonce = Buffer.from(String(env.nonce || ''), 'base64');
      const rawCt = Buffer.from(String(env.ciphertext || ''), 'base64');
      if (nonce.length !== NONCE_BYTES || rawCt.length <= TAG_BYTES) throw new Error('length');
      const data = rawCt.subarray(0, rawCt.length - TAG_BYTES);
      const tag = rawCt.subarray(rawCt.length - TAG_BYTES);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
      decipher.setAAD(Buffer.from(REPLAY_FORMAT, 'utf8'));
      decipher.setAuthTag(tag);
      const payload = JSON.parse(Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8'));
      if (payload.v !== 1 || payload.kind !== kind || payload.owner !== String(owner || '') || payload.model !== String(model || '')) throw new Error('binding');
      if (!Number.isFinite(payload.exp) || payload.exp <= now()) throw new Error('expired');
      if (!Array.isArray(payload.messages) || payload.messages.length === 0) throw new Error('messages');
      return payload.messages;
    } catch (e) {
      if (e instanceof ResponseStoreError) throw e;
      throw replayKeyError('Replay envelope is invalid, expired, or belongs to another API Key/model.');
    }
  }
  function sealReasoning(owner, response) {
    const copy = JSON.parse(JSON.stringify(response));
    const model = copy?.model || '';
    for (const item of Array.isArray(copy.output) ? copy.output : []) {
      if (!item || item.type !== 'reasoning' || item.encrypted_content) continue;
      const texts = (Array.isArray(item.content) ? item.content : []).filter((p) => p?.type === 'reasoning_text').map((p) => p.text || '');
      const summary = (Array.isArray(item.summary) ? item.summary : []).filter((p) => p?.type === 'summary_text').map((p) => p.text || '');
      const text = texts.join('') || summary.join('');
      if (!text) continue;
      item.encrypted_content = encode(owner, model, [{ role: 'assistant', content: [{ type: 'thinking', thinking: text, signature: '' }] }], { kind: 'reasoning' });
    }
    return copy;
  }
  return { put, get, delete: del, stats, encode, decode, sealReasoning };
}

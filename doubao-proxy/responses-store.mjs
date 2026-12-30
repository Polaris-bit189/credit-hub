/**
 * Responses 内存缓存：默认 store:true 时缓存响应/历史/输入项，供 previous_response_id、
 * GET/DELETE /v1/responses/{id}、GET /v1/responses/{id}/input_items 使用。
 * 约束：TTL 1 小时 / 最多 128 条 / 合计 64 MiB；超出条数/字节按 LRU 淘汰。
 * T4 在本文件追加 AES-256-GCM 回放令牌（response-replay.key）。
 */
import { createHash } from 'node:crypto';

export const RESPONSE_STORE_DEFAULTS = Object.freeze({ ttlMs: 3600 * 1000, maxEntries: 128, maxBytes: 64 * 1024 * 1024 });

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

export function createResponseStore({ now = () => Date.now(), ttlMs = RESPONSE_STORE_DEFAULTS.ttlMs, maxEntries = RESPONSE_STORE_DEFAULTS.maxEntries, maxBytes = RESPONSE_STORE_DEFAULTS.maxBytes } = {}) {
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
  return { put, get, delete: del, stats };
}

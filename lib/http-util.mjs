/**
 * HTTP 小工具：统一 JSON 响应、请求体读取（带大小上限）、池级鉴权。
 */

export function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export function readBody(req, { limitBytes = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function requestKey(req) {
  return req.headers['x-api-key'] || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
}

/**
 * 鉴权：只认配置里的 poolApiKey（单个字符串）或 poolApiKeys（字符串数组，多用户/多 key）；
 * 配置缺失时一律拒绝（不再接受写死的 pool-local-key 后门）。
 */
export function authorized(cfg, req) {
  if (!cfg) return false;
  const key = requestKey(req);
  if (!key) return false;
  const list = [];
  if (cfg.poolApiKey) list.push(cfg.poolApiKey);
  if (Array.isArray(cfg.poolApiKeys)) for (const k of cfg.poolApiKeys) if (k) list.push(k);
  if (!list.length) return false;
  return list.includes(key);
}

/** 该请求用的 key 是否命中 poolApiKeys（用于区分付费用户/免费用户，可选） */
export function matchedApiKey(cfg, req) {
  const key = requestKey(req);
  if (!key) return null;
  if (cfg?.poolApiKey === key) return { key, kind: 'primary' };
  if (Array.isArray(cfg?.poolApiKeys)) {
    const i = cfg.poolApiKeys.indexOf(key);
    if (i >= 0) return { key, kind: 'multi', index: i };
  }
  return null;
}

/** 给页面/日志显示的脱敏 key：前 4 位 + ···· + 后 4 位；太短或空 → '' */
export function maskKey(k) {
  const s = String(k || '');
  if (!s) return '';
  if (s.length <= 8) return s.slice(0, 2) + '····';
  return s.slice(0, 4) + '····' + s.slice(-4);
}
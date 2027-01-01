/**
 * 豆包图片上传（移植自 DoubaoWork2API image_upload.py）：
 * /alice/resource/prepare_upload → ImageX ApplyImageUpload → transfer → CommitImageUpload → /alice/resource/register。
 * 纯 Node 内置模块；fetch/now/uuid 可注入，便于单测。Cookie 只发豆包 API，ImageX/存储域名只带短时 STS 签名。
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import { isIP } from 'node:net';
import { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES, sniffImageMime } from './core/request.mjs';

export { IMAGE_MIME_TYPES, MAX_IMAGE_BYTES };
export const IMAGE_UPLOAD_TIMEOUT_MS = 30000;
export const IMAGE_UPLOAD_PATHS = Object.freeze({
  prepare: '/alice/resource/prepare_upload',
  register: '/alice/resource/register',
});

export class ImageUploadError extends Error {
  constructor(message, { code = 'image_upload_failed', status = 0, stage = '' } = {}) {
    super(message);
    this.name = 'ImageUploadError';
    this.code = code;
    this.status = status;
    this.stage = stage;
  }
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

/** IEEE CRC32（8 位小写 hex）。 */
export function crc32Hex(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  let crc = 0xffffffff;
  for (const b of buf) crc = (CRC_TABLE[(crc ^ b) & 0xff] ^ (crc >>> 8)) >>> 0;
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

const sniffMime = sniffImageMime;

export function allowedUploadHost(host, { imagex = false } = {}) {
  if (typeof host !== 'string' || host === '' || /[/@:]/.test(host)) {
    throw new ImageUploadError('豆包返回了非法的图片上传域名', { code: 'image_upload_failed', status: 502, stage: 'host' });
  }
  const name = host.toLowerCase();
  const ok = imagex
    ? (name === 'imagex.bytedanceapi.com' || name === 'imagex.volcengineapi.com')
    : ['snssdk.com', 'byteimg.com', 'volces.com'].some((suffix) => name.endsWith('.' + suffix));
  if (!ok) throw new ImageUploadError('豆包返回了不受支持的图片上传域名', { code: 'image_upload_failed', status: 502, stage: 'host' });
  return 'https://' + name;
}

function rfc3986(v) {
  return encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

export function imagexQuery(params = {}) {
  return Object.keys(params).sort().map((k) => `${rfc3986(k)}=${rfc3986(params[k])}`).join('&');
}

export function signImagexRequest({ method, params, credentials, body = Buffer.alloc(0), now = new Date() } = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8');
  const timestamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const day = timestamp.slice(0, 8);
  const scope = `${day}/cn-north-1/imagex/aws4_request`;
  const headers = { 'x-amz-date': timestamp, 'x-amz-security-token': credentials.session_token };
  if (buf.length > 0) headers['x-amz-content-sha256'] = crypto.createHash('sha256').update(buf).digest('hex');
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(';');
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const query = imagexQuery(params);
  const payloadHash = crypto.createHash('sha256').update(buf).digest('hex');
  const canonical = [String(method).toUpperCase(), '/', query, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', timestamp, scope, crypto.createHash('sha256').update(canonical).digest('hex')].join('\n');
  let key = Buffer.from('AWS4' + credentials.secret_key);
  for (const part of [day, 'cn-north-1', 'imagex', 'aws4_request']) key = crypto.createHmac('sha256', key).update(part).digest();
  const signature = crypto.createHmac('sha256', key).update(toSign).digest('hex');
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${credentials.access_key}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

export function attachmentOf(uploaded) {
  const format = String(uploaded?.mimeType || '').split('/')[1] || '';
  return {
    type: 1,
    identifier: uploaded.identifier,
    image: {
      name: uploaded.filename,
      uri: uploaded.uri,
      image_ori: { url: '', width: uploaded.width || 0, height: uploaded.height || 0, format, url_formats: {} },
    },
    parse_state: 1, review_state: 1, upload_status: 1, progress: 100, src: '',
  };
}

export function buildAttachmentBlock(attachments, { id = crypto.randomUUID() } = {}) {
  return {
    block_type: 10052, block_id: id, parent_id: '', meta_info: [], extra_info: {}, append_fields: [],
    content: { attachment_block: { attachments }, pc_event_block: '' },
  };
}

export function validateImageBytes({ data, mimeType, filename, maxBytes = MAX_IMAGE_BYTES } = {}) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  const mt = String(mimeType || '').toLowerCase();
  if (!IMAGE_MIME_TYPES.includes(mt)) {
    throw new ImageUploadError(`不支持的图片类型: ${mt || '(空)'}`, { code: 'invalid_image_input', status: 400, stage: 'input' });
  }
  if (buf.length === 0) throw new ImageUploadError('图片数据不能为空', { code: 'invalid_image_input', status: 400, stage: 'input' });
  if (buf.length > maxBytes) throw new ImageUploadError('图片超过大小上限', { code: 'image_too_large', status: 413, stage: 'input' });
  const actual = sniffImageMime(buf);
  if (!actual || actual !== mt) {
    throw new ImageUploadError('不支持的图片数据：内容与声明的 media_type 不符', { code: 'invalid_image_input', status: 400, stage: 'input' });
  }
  const ext = mt.split('/')[1] === 'jpeg' ? 'jpg' : mt.split('/')[1];
  const safeName = typeof filename === 'string' && filename.trim() ? filename.trim().slice(0, 120) : `image.${ext}`;
  return { data: buf, mimeType: mt, filename: safeName };
}

export function parseImageDataUrl(url, { maxBytes = MAX_IMAGE_BYTES } = {}) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(url || ''));
  if (!m) throw new ImageUploadError('不支持的图片 data URL', { code: 'invalid_image_input', status: 400, stage: 'input' });
  return validateImageBytes({ data: Buffer.from(m[2], 'base64'), mimeType: m[1].toLowerCase(), maxBytes });
}

function cookieValue(cookie, name) {
  for (const part of String(cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return '';
}

function isAbortError(e) {
  return e?.name === 'AbortError' || e?.code === 'ABORT_ERR';
}

function abortError() {
  const e = new Error('aborted');
  e.name = 'AbortError';
  return e;
}

/** 在 signal 超时窗口内读取响应体；即使响应体实现不响应 signal，也会在 abort 时立即失败。 */
function readWithSignal(startRead, signal) {
  if (signal?.aborted) return Promise.reject(abortError());
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  const read = Promise.resolve().then(startRead);
  read.catch(() => {}); // abort 先胜出时避免读体后续失败成为未处理拒绝
  return Promise.race([read, aborted]).finally(() => { signal?.removeEventListener('abort', onAbort); });
}

const defaultFetch = (...args) => fetch(...args);

function normalizeHostname(hostname) {
  let h = String(hostname || '').toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

function ipv4ToInt(ip) {
  const parts = String(ip).split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const x = Number(part);
    if (x > 255) return null;
    n = n * 256 + x;
  }
  return n >>> 0;
}

/** 私有/回环/链路本地/保留/多播 IPv4（n 为无符号 32 位整数） */
function isBlockedIPv4Int(n) {
  const a = (n >>> 24) & 255;
  const b = (n >>> 16) & 255;
  const c = (n >>> 8) & 255;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function ipv6ToBigInt(ip) {
  let s = String(ip).toLowerCase();
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    s = s.slice(0, -v4[1].length) + ((n >>> 16) & 0xffff).toString(16) + ':' + (n & 0xffff).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part === '' ? [] : part.split(':'));
  const left = parse(halves[0]);
  const right = halves.length === 2 ? parse(halves[1]) : [];
  for (const g of [...left, ...right]) if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
  let groups;
  if (halves.length === 2) {
    if (left.length + right.length > 7) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  } else {
    if (left.length !== 8) return null;
    groups = left;
  }
  let v = 0n;
  for (const g of groups) v = (v << 16n) | BigInt(parseInt(g, 16));
  return v;
}

/** IPv6 私有/回环/链路本地/保留/多播，以及内嵌 IPv4 的映射/NAT64/6to4 地址 */
function isBlockedIPv6BigInt(v) {
  if (v === 0n || v === 1n) return true; // :: 与 ::1
  const prefix96 = v >> 32n;
  const low32 = Number(v & 0xffffffffn);
  if (prefix96 === 0n) return true; // ::/96 IPv4-compatible
  if (prefix96 === 0xffffn) return isBlockedIPv4Int(low32); // ::ffff:0:0/96 IPv4-mapped
  if (prefix96 === 0x64ff9b0000000000000000n) return isBlockedIPv4Int(low32); // 64:ff9b::/96 NAT64
  const top64 = v >> 64n;
  if (top64 === 0x0100000000000000n) return true; // 100::/64 discard-only
  const top32 = Number(v >> 96n);
  if (top32 === 0x20010db8) return true; // 2001:db8::/32 文档地址
  if (top32 === 0x20010000) return true; // 2001::/32 Teredo
  if ((top32 & 0xffff0000) === 0x20020000) return true; // 2002::/16 6to4
  if ((v >> 121n) === 0x7en) return true; // fc00::/7 唯一本地地址
  const top10 = Number(v >> 118n);
  if (top10 === 0x3fa || top10 === 0x3fb) return true; // fe80::/10 链路本地、fec0::/10 站点本地
  if ((v >> 120n) === 0xffn) return true; // ff00::/8 多播
  return false;
}

function isBlockedIp(ip) {
  const version = isIP(ip);
  if (version === 4) {
    const n = ipv4ToInt(ip);
    return n === null ? true : isBlockedIPv4Int(n);
  }
  if (version === 6) {
    const v = ipv6ToBigInt(ip);
    return v === null ? true : isBlockedIPv6BigInt(v);
  }
  return false;
}

function isBlockedHostname(host) {
  if (!host) return true;
  if (host === 'localhost' || host === 'localhost.localdomain') return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  return isIP(host) !== 0 && isBlockedIp(host);
}

/** URL 图片只允许公网 http(s)：拒绝私有/回环/链路本地字面量与解析到这些地址的域名。 */
async function assertPublicImageUrl(parsed, { lookupImpl, signal } = {}) {
  const host = normalizeHostname(parsed.hostname);
  if (!host || isBlockedHostname(host)) {
    throw new ImageUploadError('图片 URL 指向不允许访问的地址', { code: 'invalid_image_input', status: 400, stage: 'input' });
  }
  if (isIP(host)) {
    if (isBlockedIp(host)) throw new ImageUploadError('图片 URL 指向不允许访问的地址', { code: 'invalid_image_input', status: 400, stage: 'input' });
    return;
  }
  if (!lookupImpl) return;
  let list;
  try {
    list = await readWithSignal(() => lookupImpl(host, { all: true, verbatim: true }), signal);
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) throw new ImageUploadError('图片下载超时', { code: 'image_timeout', status: 504, stage: 'download' });
    throw new ImageUploadError('图片下载失败', { code: 'image_download_failed', status: 502, stage: 'download' });
  }
  if (!Array.isArray(list)) list = list ? [list] : [];
  if (list.length === 0) throw new ImageUploadError('图片下载失败', { code: 'image_download_failed', status: 502, stage: 'download' });
  for (const item of list) {
    const addr = typeof item === 'string' ? item : item?.address;
    if (!addr || isBlockedIp(String(addr))) {
      throw new ImageUploadError('图片 URL 指向不允许访问的地址', { code: 'invalid_image_input', status: 400, stage: 'input' });
    }
  }
}

export async function resolveImageSource(source, { fetchImpl = defaultFetch, timeoutMs = 20000, maxBytes = MAX_IMAGE_BYTES, lookupImpl } = {}) {
  if (!source || typeof source !== 'object') throw new ImageUploadError('不支持的图片 source', { code: 'invalid_image_input', status: 400, stage: 'input' });
  if (source.type === 'base64') {
    return validateImageBytes({ data: Buffer.from(String(source.data || ''), 'base64'), mimeType: String(source.media_type || '').toLowerCase(), maxBytes });
  }
  if (source.type !== 'url') throw new ImageUploadError('不支持的图片 source 类型', { code: 'invalid_image_input', status: 400, stage: 'input' });
  const url = String(source.url || '');
  if (/^data:/i.test(url)) return parseImageDataUrl(url, { maxBytes });
  let parsed;
  try { parsed = new URL(url); } catch { throw new ImageUploadError('不支持的图片 URL', { code: 'invalid_image_input', status: 400, stage: 'input' }); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ImageUploadError('不支持的图片 URL 协议', { code: 'invalid_image_input', status: 400, stage: 'input' });
  }
  const lookup = lookupImpl !== undefined
    ? lookupImpl
    : (fetchImpl === defaultFetch || fetchImpl === globalThis.fetch ? dns.lookup : null);
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
  try {
    let current = parsed;
    for (let redirects = 0; redirects <= 3; redirects++) {
      // 逐跳校验协议/主机与 DNS 解析结果，自动重定向关闭，避免被 3xx 引到内网地址
      await assertPublicImageUrl(current, { lookupImpl: lookup, signal: controller.signal });
      let res;
      try {
        res = await fetchImpl(current.href, { method: 'GET', redirect: 'manual', signal: controller.signal });
      } catch (e) {
        if (isAbortError(e)) throw new ImageUploadError('图片下载超时', { code: 'image_timeout', status: 504, stage: 'download' });
        throw new ImageUploadError('图片下载失败', { code: 'image_download_failed', status: 502, stage: 'download' });
      }
      const status = Number(res?.status || 0);
      if (status >= 300 && status < 400) {
        let location = '';
        try { location = String(res?.headers?.get?.('location') || ''); } catch {}
        if (!location || redirects >= 3) throw new ImageUploadError(`图片下载失败（HTTP ${status} 重定向）`, { code: 'image_download_failed', status: 502, stage: 'download' });
        let next;
        try { next = new URL(location, current); } catch { throw new ImageUploadError('图片下载失败：重定向地址不合法', { code: 'image_download_failed', status: 502, stage: 'download' }); }
        if (next.protocol !== 'http:' && next.protocol !== 'https:') {
          throw new ImageUploadError('图片下载失败：重定向地址协议不受支持', { code: 'image_download_failed', status: 502, stage: 'download' });
        }
        try {
          const cancel = res?.body?.cancel?.();
          if (cancel && typeof cancel.catch === 'function') cancel.catch(() => {});
        } catch {}
        current = next;
        continue;
      }
      if (!res?.ok) throw new ImageUploadError(`图片下载失败（HTTP ${status}）`, { code: 'image_download_failed', status: 502, stage: 'download' });
      let buf;
      try {
        buf = Buffer.from(await readWithSignal(() => res.arrayBuffer(), controller.signal));
      } catch (e) {
        if (isAbortError(e) || controller.signal.aborted) throw new ImageUploadError('图片下载超时', { code: 'image_timeout', status: 504, stage: 'download' });
        throw new ImageUploadError('图片下载失败', { code: 'image_download_failed', status: 502, stage: 'download' });
      }
      if (buf.length > maxBytes) throw new ImageUploadError('图片超过大小上限', { code: 'image_too_large', status: 413, stage: 'download' });
      const ct = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
      const mime = IMAGE_MIME_TYPES.includes(ct) ? ct : sniffImageMime(buf);
      return validateImageBytes({ data: buf, mimeType: mime, maxBytes });
    }
    throw new ImageUploadError('图片下载失败：重定向次数过多', { code: 'image_download_failed', status: 502, stage: 'download' });
  } finally { clearTimeout(timer); }
}

export function createImageUploader({
  fetchImpl = defaultFetch, baseUrl = 'https://www.doubao.com',
  timeoutMs = IMAGE_UPLOAD_TIMEOUT_MS, maxBytes = MAX_IMAGE_BYTES,
  now = () => new Date(), uuid = () => crypto.randomUUID(),
} = {}) {
  const base = String(baseUrl || 'https://www.doubao.com').replace(/\/+$/, '');

  async function request(url, init, stage) {
    const controller = new AbortController();
    const timer = setTimeout(() => { try { controller.abort(); } catch {} }, timeoutMs);
    try {
      let res;
      try {
        res = await fetchImpl(url, { ...init, signal: controller.signal });
      } catch (e) {
        if (isAbortError(e)) throw new ImageUploadError('豆包图片上传超时', { code: 'image_timeout', status: 504, stage });
        throw new ImageUploadError('豆包图片接口连接失败', { code: 'image_upload_failed', status: 502, stage });
      }
      return await parseUploadResponse(res, stage, controller.signal);
    } finally { clearTimeout(timer); }
  }
  function classifyStatus(status, stage) {
    // 401/403 与 3xx 重定向都视为登录态失效
    if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
      return new ImageUploadError('豆包图片上传登录已失效', { code: 'image_login_required', status: 401, stage });
    }
    if (status === 429) return new ImageUploadError('豆包图片上传被限流', { code: 'image_rate_limited', status: 502, stage });
    return new ImageUploadError(`豆包图片接口返回 HTTP ${status}`, { code: 'image_upload_failed', status: 502, stage });
  }
  async function parseUploadResponse(res, stage, signal) {
    const status = Number(res?.status || 0);
    if (!res?.ok) throw classifyStatus(status, stage);
    let text = '';
    try {
      text = await readWithSignal(() => res.text(), signal);
    } catch (e) {
      if (isAbortError(e) || signal?.aborted) throw new ImageUploadError('豆包图片上传超时', { code: 'image_timeout', status: 504, stage });
      throw new ImageUploadError(`豆包图片 ${stage} 读取失败`, { code: 'image_upload_failed', status: 502, stage });
    }
    let body;
    try { body = JSON.parse(text); } catch { throw new ImageUploadError(`豆包图片 ${stage} 返回了非 JSON`, { code: 'image_upload_failed', status: 502, stage }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ImageUploadError(`豆包图片 ${stage} 响应格式异常`, { code: 'image_upload_failed', status: 502, stage });
    const meta = body.ResponseMetadata || {};
    if (typeof meta === 'object' && meta && meta.Error) throw new ImageUploadError(`豆包图片 ${stage} 被上游拒绝`, { code: 'image_upload_failed', status: 502, stage });
    return body;
  }

  async function upload({ cookie, image, queryParams = '' } = {}) {
    const normalized = validateImageBytes({ ...(image || {}), maxBytes });
    const q = queryParams instanceof URLSearchParams ? queryParams.toString() : String(queryParams || '');
    const qs = q ? '?' + q : '';
    const csrf = cookieValue(cookie, 'passport_csrf_token') || cookieValue(cookie, 'passport_csrf_token_default');
    const apiHeaders = {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 DoubaoCli/2.42.1',
      origin: base, referer: base + '/chat/', 'agw-js-conv': 'str',
      cookie: String(cookie || ''),
      ...(csrf ? { 'x-tt-passport-csrf-token': csrf } : {}),
    };
    async function apiPost(path, payload, stage) {
      const body = await request(`${base}${path}${qs}`, { method: 'POST', headers: apiHeaders, body: JSON.stringify(payload) }, stage);
      const data = body.data;
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ImageUploadError('豆包图片接口没有返回资源数据', { code: 'image_upload_failed', status: 502, stage });
      return data;
    }

    const prepared = await apiPost(IMAGE_UPLOAD_PATHS.prepare, { tenant_id: '5', scene_id: '5', resource_type: 2 }, 'prepare');
    const imagexBase = allowedUploadHost(prepared.upload_host, { imagex: true });
    const credentials = prepared.upload_auth_token;
    const serviceId = prepared.service_id;
    if (!credentials || typeof credentials !== 'object' || !['access_key', 'secret_key', 'session_token'].every((k) => typeof credentials[k] === 'string' && credentials[k])) {
      throw new ImageUploadError('豆包图片接口返回的 upload_auth_token 不完整', { code: 'image_upload_failed', status: 502, stage: 'prepare' });
    }
    if (typeof serviceId !== 'string' || !serviceId) throw new ImageUploadError('豆包图片接口返回的 service_id 不合法', { code: 'image_upload_failed', status: 502, stage: 'prepare' });

    const name = normalized.filename;
    const ext = name.includes('.') ? '.' + name.split('.').pop() : `.${normalized.mimeType.split('/')[1]}`;
    const applyParams = {
      Action: 'ApplyImageUpload', Version: '2018-08-01', ServiceId: serviceId,
      FileSize: String(normalized.data.length), FileExtension: ext,
      s: crypto.randomBytes(6).toString('hex'), device_platform: 'web',
    };
    const applied = await request(`${imagexBase}/?${imagexQuery(applyParams)}`, {
      method: 'GET', headers: signImagexRequest({ method: 'GET', params: applyParams, credentials, now: now() }),
    }, 'apply');
    let uri, sessionKey, uploadAuth, uploadBase;
    try {
      const address = applied.Result.UploadAddress;
      const info = address.StoreInfos[0];
      uploadBase = allowedUploadHost(address.UploadHosts[0]);
      uri = info.StoreUri;
      sessionKey = address.SessionKey;
      uploadAuth = info.Auth;
      if (![uri, sessionKey, uploadAuth].every((v) => typeof v === 'string' && v)) throw new Error('missing');
      if (uri.startsWith('/') || uri.split('/').includes('..') || /^[a-z][a-z0-9+.-]*:/i.test(uri)) throw new Error('bad uri');
    } catch {
      throw new ImageUploadError('豆包返回的图片上传地址不完整', { code: 'image_upload_failed', status: 502, stage: 'apply' });
    }
    const encodedUri = uri.split('/').map(encodeURIComponent).join('/');
    const transferred = await request(`${uploadBase}/upload/v1/${encodedUri}`, {
      method: 'POST',
      headers: {
        Authorization: uploadAuth,
        'Content-CRC32': crc32Hex(normalized.data),
        'Content-Type': 'application/octet-stream',
      },
      body: normalized.data,
    }, 'transfer');
    if (!['0', '2000'].includes(String(transferred.code ?? 2000))) {
      throw new ImageUploadError('豆包图片上传被拒绝', { code: 'image_transfer_failed', status: 502, stage: 'transfer' });
    }
    const commitParams = { Action: 'CommitImageUpload', Version: '2018-08-01', ServiceId: serviceId };
    const commitBody = Buffer.from(JSON.stringify({ SessionKey: sessionKey }), 'utf8');
    const signed = signImagexRequest({ method: 'POST', params: commitParams, credentials, body: commitBody, now: now() });
    signed['Content-Type'] = 'application/json';
    const committed = await request(`${imagexBase}/?${imagexQuery(commitParams)}`, { method: 'POST', headers: signed, body: commitBody }, 'commit');
    const results = committed?.Result?.Results;
    if (!Array.isArray(results) || results.length === 0 || results.some((item) => !item || item.UriStatus !== 2000)) {
      throw new ImageUploadError('豆包图片提交未被接受', { code: 'image_commit_failed', status: 502, stage: 'commit' });
    }

    const identifier = uuid().replace(/-/g, '');
    const digest = crypto.createHash('md5').update(normalized.data).digest('hex');
    const registered = await apiPost(IMAGE_UPLOAD_PATHS.register, {
      tenant_id: '5', scene_id: '5',
      resource_list: [{
        uri, resource_type: 2,
        meta: { image_meta: {
          data: { md5: digest, identifier },
          parse_extra: {},
          image_info: { file_name: name, format: normalized.mimeType.split('/')[1], size: normalized.data.length },
        } },
      }],
    }, 'register');
    const record = registered[uri];
    if (!record || typeof record !== 'object' || !record.resource_id) {
      throw new ImageUploadError('豆包图片注册没有返回 resource_id', { code: 'image_register_failed', status: 502, stage: 'register' });
    }
    const out = { uri, identifier, filename: name, mimeType: normalized.mimeType, width: 0, height: 0 };
    return { ...out, attachment: attachmentOf(out) };
  }

  return { upload };
}

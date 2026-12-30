// Gate-Cmd: node --test tests/acceptance/m3_gate_task_1.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as iu from '../../doubao-proxy/image-upload.mjs';

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const GIF = Buffer.from('47494638396101000100', 'hex');
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const PNG_B64 = PNG.toString('base64');

function getHeader(headers, name) {
  if (!headers) return undefined;
  if (typeof headers.get === 'function') { const v = headers.get(name); return v === null ? undefined : v; }
  if (Array.isArray(headers)) {
    for (const pair of headers) if (String(pair[0]).toLowerCase() === name.toLowerCase()) return pair[1];
    return undefined;
  }
  if (headers instanceof Map) {
    for (const [k, v] of headers) if (String(k).toLowerCase() === name.toLowerCase()) return v;
    return undefined;
  }
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === name.toLowerCase()) return v;
  return undefined;
}

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

function abortError() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

const waitAbort = (init) => new Promise((_, reject) => {
  const err = abortError();
  const sig = init?.signal;
  if (sig?.aborted) return reject(err);
  sig?.addEventListener?.('abort', () => reject(err), { once: true });
  const t = setTimeout(() => reject(Object.assign(new Error('fake fetch hang'), { name: 'TimeoutError' })), 2000);
  t.unref?.();
});

const URI = 'tos-cn-i-test/abc123';
const STAGES = {
  prepare: { ResponseMetadata: {}, data: { upload_host: 'imagex.bytedanceapi.com', upload_auth_token: { access_key: 'AKTEST', secret_key: 'SECRETTEST', session_token: 'TOK' }, service_id: 'svc-1' } },
  apply: { ResponseMetadata: {}, Result: { UploadAddress: { StoreInfos: [{ StoreUri: URI, Auth: 'UPLOAD_AUTH_TOKEN' }], UploadHosts: ['p3.byteimg.com'], SessionKey: 'session-1' } } },
  transfer: { ResponseMetadata: {}, code: 2000 },
  commit: { ResponseMetadata: {}, Result: { Results: [{ UriStatus: 2000, Uri: URI }] } },
  register: { ResponseMetadata: {}, data: { [URI]: { resource_id: 'res-1' } } },
};

function stageOf(url) {
  const u = new URL(String(url));
  if (u.pathname.endsWith('/alice/resource/prepare_upload')) return 'prepare';
  if (u.pathname.endsWith('/alice/resource/register')) return 'register';
  if (u.hostname === 'imagex.bytedanceapi.com' || u.hostname === 'imagex.volcengineapi.com') {
    const action = u.searchParams.get('Action');
    if (action === 'ApplyImageUpload') return 'apply';
    if (action === 'CommitImageUpload') return 'commit';
  }
  if (u.hostname.endsWith('.byteimg.com') || u.hostname.endsWith('.snssdk.com') || u.hostname.endsWith('.volces.com')) {
    if (u.pathname.startsWith('/upload/v1/')) return 'transfer';
  }
  return 'unknown';
}

function fakeUploadFetch(overrides = {}, calls = []) {
  return async (url, init = {}) => {
    calls.push({ url: String(url), method: String(init.method || 'GET').toUpperCase(), headers: init.headers, body: init.body });
    const stage = stageOf(url);
    const ov = overrides[stage];
    if (typeof ov === 'function') return ov(url, init, calls);
    if (ov instanceof Response) return ov;
    if (ov && ov.__status) return jsonResponse(ov.body ?? {}, ov.__status);
    const body = ov ?? STAGES[stage];
    if (body === undefined) throw new Error(`unexpected upload URL: ${url}`);
    return jsonResponse(body);
  };
}

async function expectUploadError(overrides, code, status) {
  const calls = [];
  const uploader = iu.createImageUploader({ fetchImpl: fakeUploadFetch(overrides, calls), baseUrl: 'https://api.doubao.test', timeoutMs: 1000 });
  let err;
  try {
    await uploader.upload({ cookie: 'sessionid=SECRET', image: { data: PNG, mimeType: 'image/png', filename: 'cat.png' } });
  } catch (e) { err = e; }
  assert.ok(err, `expected upload to reject with ${code}`);
  assert.equal(err.name, 'ImageUploadError');
  assert.equal(err.code, code);
  if (status !== undefined) assert.equal(err.status, status);
  return calls;
}

test('task1: constants, exports, ImageUploadError, crc32Hex, allowedUploadHost, imagexQuery and AWS4 signature vector', () => {
  for (const name of ['MAX_IMAGE_BYTES', 'IMAGE_UPLOAD_TIMEOUT_MS', 'IMAGE_UPLOAD_PATHS', 'ImageUploadError', 'crc32Hex', 'allowedUploadHost', 'imagexQuery', 'signImagexRequest', 'attachmentOf', 'buildAttachmentBlock', 'validateImageBytes', 'parseImageDataUrl', 'resolveImageSource', 'createImageUploader']) {
    assert.equal(Object.prototype.hasOwnProperty.call(iu, name), true, `image-upload missing export ${name}`);
  }
  assert.equal(iu.MAX_IMAGE_BYTES, 10 * 1024 * 1024);
  assert.equal(iu.IMAGE_UPLOAD_TIMEOUT_MS, 30000);
  assert.deepEqual(iu.IMAGE_UPLOAD_PATHS, { prepare: '/alice/resource/prepare_upload', register: '/alice/resource/register' });

  const err = new iu.ImageUploadError('boom');
  assert.equal(err instanceof Error, true);
  assert.equal(err.name, 'ImageUploadError');
  assert.equal(err.message, 'boom');
  assert.equal(err.code, 'image_upload_failed');
  assert.equal(err.status, 0);
  assert.equal(err.stage, '');

  assert.equal(iu.crc32Hex(Buffer.from('123456789')), 'cbf43926');
  assert.equal(iu.crc32Hex(new Uint8Array(Buffer.from('hello'))), '3610a686');
  assert.equal(iu.crc32Hex(Buffer.alloc(0)), '00000000');

  assert.equal(iu.allowedUploadHost('imagex.bytedanceapi.com', { imagex: true }), 'https://imagex.bytedanceapi.com');
  assert.equal(iu.allowedUploadHost('imagex.volcengineapi.com', { imagex: true }), 'https://imagex.volcengineapi.com');
  assert.equal(iu.allowedUploadHost('p3.byteimg.com'), 'https://p3.byteimg.com');
  assert.equal(iu.allowedUploadHost('my.snssdk.com'), 'https://my.snssdk.com');
  assert.equal(iu.allowedUploadHost('bucket.volces.com'), 'https://bucket.volces.com');
  for (const bad of ['evil.com', 'evil.com.snssdk.com.evil.com', '127.0.0.1', 'imagex.bytedanceapi.com.evil.com', 'https://p3.byteimg.com', 'user@p3.byteimg.com', 'p3.byteimg.com:443']) {
    assert.throws(() => iu.allowedUploadHost(bad, { imagex: false }), (e) => e instanceof iu.ImageUploadError && e.code === 'image_upload_failed', `host ${bad} rejected`);
  }
  assert.throws(() => iu.allowedUploadHost('evil.example.com', { imagex: true }), (e) => e instanceof iu.ImageUploadError && e.code === 'image_upload_failed');

  assert.equal(iu.imagexQuery({ b: 'x y', a: '/' }), 'a=%2F&b=x%20y');
  assert.equal(iu.imagexQuery({ b: '2', a: '1' }), 'a=1&b=2');

  const params = { Action: 'ApplyImageUpload', Version: '2018-08-01', ServiceId: 'svc-1', FileSize: '4', FileExtension: '.png', device_platform: 'web' };
  const signed = iu.signImagexRequest({
    method: 'GET',
    params,
    credentials: { access_key: 'AKTEST', secret_key: 'SECRETTEST', session_token: 'TOK' },
    now: new Date('2024-01-02T03:04:05Z'),
  });
  assert.equal(signed['x-amz-date'], '20240102T030405Z');
  assert.equal(signed['x-amz-security-token'], 'TOK');
  assert.equal(Object.prototype.hasOwnProperty.call(signed, 'x-amz-content-sha256'), false, 'empty body has no x-amz-content-sha256');
  assert.equal(typeof signed.Authorization, 'string');
  assert.match(signed.Authorization, /^AWS4-HMAC-SHA256 /);
  assert.ok(signed.Authorization.includes('Credential=AKTEST/'), 'credential access key in Authorization');
  assert.ok(signed.Authorization.includes('Signature=5784b9ca07575df8393fe28d6e3b29a59c2051ddc92b130d879d64897007d044'), `unexpected Authorization: ${signed.Authorization}`);

  const body = Buffer.from('{"SessionKey":"session-1"}');
  const signedPost = iu.signImagexRequest({
    method: 'POST',
    params: { Action: 'CommitImageUpload', Version: '2018-08-01', ServiceId: 'svc-1' },
    credentials: { access_key: 'AKTEST', secret_key: 'SECRETTEST', session_token: 'TOK' },
    body,
    now: new Date('2024-01-02T03:04:05Z'),
  });
  assert.equal(signedPost['x-amz-content-sha256'], crypto.createHash('sha256').update(body).digest('hex'));
});

test('task1: attachmentOf shape and buildAttachmentBlock attachment_block structure', () => {
  const att = iu.attachmentOf({ uri: 'tos://u', identifier: 'id1', filename: 'f.png', mimeType: 'image/png', width: 640, height: 480 });
  assert.deepEqual(att, {
    type: 1,
    identifier: 'id1',
    image: {
      name: 'f.png',
      uri: 'tos://u',
      image_ori: { url: '', width: 640, height: 480, format: 'png', url_formats: {} },
    },
    parse_state: 1, review_state: 1, upload_status: 1, progress: 100, src: '',
  });

  const attachments = [att, { ...att, identifier: 'id2' }];
  const block = iu.buildAttachmentBlock(attachments, { id: 'fixed-id' });
  assert.equal(block.block_type, 10052);
  assert.equal(block.block_id, 'fixed-id');
  assert.equal(block.parent_id, '');
  assert.deepEqual(block.meta_info, []);
  assert.deepEqual(block.extra_info, {});
  assert.deepEqual(block.append_fields, []);
  assert.deepEqual(block.content, { attachment_block: { attachments }, pc_event_block: '' });

  const generated = iu.buildAttachmentBlock(attachments);
  assert.equal(typeof generated.block_id, 'string');
  assert.ok(generated.block_id.length > 0, 'block_id generated');
  assert.equal(generated.block_type, 10052);
  assert.deepEqual(generated.content.attachment_block.attachments, attachments);
  assert.notEqual(generated.block_id, '');
});

test('task1: validateImageBytes, parseImageDataUrl and resolveImageSource error classification', async () => {
  for (const [bytes, mime] of [[PNG, 'image/png'], [JPEG, 'image/jpeg'], [GIF, 'image/gif'], [WEBP, 'image/webp']]) {
    const r = iu.validateImageBytes({ data: bytes, mimeType: mime, filename: 'a.bin' });
    assert.equal(Buffer.isBuffer(r.data), true);
    assert.equal(r.data.equals(bytes), true);
    assert.equal(r.mimeType, mime);
    assert.equal(r.filename, 'a.bin');
  }
  const badSpecs = [
    { data: Buffer.from('AAAA'), mimeType: 'image/png' },
    { data: PNG, mimeType: 'image/jpeg' },
    { data: PNG, mimeType: 'image/svg+xml' },
    { data: Buffer.alloc(0), mimeType: 'image/png' },
  ];
  for (const spec of badSpecs) {
    assert.throws(() => iu.validateImageBytes(spec), (e) => e instanceof iu.ImageUploadError && e.code === 'invalid_image_input');
  }
  assert.throws(
    () => iu.validateImageBytes({ data: PNG, mimeType: 'image/png', maxBytes: 4 }),
    (e) => e instanceof iu.ImageUploadError && e.code === 'image_too_large',
  );

  const parsed = iu.parseImageDataUrl(`data:image/png;base64,${PNG_B64}`);
  assert.equal(parsed.mimeType, 'image/png');
  assert.equal(parsed.data.equals(PNG), true);
  assert.equal(typeof parsed.filename, 'string');
  for (const bad of [
    'https://example.com/a.png',
    'data:image/png,rawdata',
    `data:image/svg+xml;base64,${PNG_B64}`,
    'data:image/png;base64,AAAA',
  ]) {
    assert.throws(() => iu.parseImageDataUrl(bad), (e) => e instanceof iu.ImageUploadError && e.code === 'invalid_image_input', `bad data URL ${bad}`);
  }

  const fromBase64 = await iu.resolveImageSource({ type: 'base64', media_type: 'image/png', data: PNG_B64 });
  assert.equal(fromBase64.mimeType, 'image/png');
  assert.equal(fromBase64.data.equals(PNG), true);

  let fetchedUrl = '';
  const fromUrl = await iu.resolveImageSource({ type: 'url', url: 'https://example.com/pic.png' }, {
    fetchImpl: async (url) => {
      fetchedUrl = String(url);
      return new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } });
    },
  });
  assert.equal(fetchedUrl, 'https://example.com/pic.png');
  assert.equal(fromUrl.mimeType, 'image/png');
  assert.equal(fromUrl.data.equals(PNG), true);

  const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
  let e = await errOf(() => iu.resolveImageSource({ type: 'bogus' }));
  assert.ok(e instanceof iu.ImageUploadError && e.code === 'invalid_image_input' && e.status === 400, 'invalid source');
  e = await errOf(() => iu.resolveImageSource({ type: 'url', url: 'ftp://x/a.png' }));
  assert.ok(e instanceof iu.ImageUploadError && e.code === 'invalid_image_input' && e.status === 400, 'ftp URL');
  e = await errOf(() => iu.resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => new Response('nope', { status: 404 }),
  }));
  assert.ok(e instanceof iu.ImageUploadError && e.code === 'image_download_failed' && e.status === 502, 'download 404');
  e = await errOf(() => iu.resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  }));
  assert.ok(e instanceof iu.ImageUploadError && e.code === 'image_download_failed' && e.status === 502, 'download network');
  e = await errOf(() => iu.resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    timeoutMs: 25,
    fetchImpl: async (url, init) => waitAbort(init),
  }));
  assert.ok(e instanceof iu.ImageUploadError && e.code === 'image_timeout' && e.status === 504, 'download timeout');
  e = await errOf(() => iu.resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => new Response(PNG, { status: 200, headers: { 'content-type': 'image/png' } }),
    maxBytes: 4,
  }));
  assert.ok(e instanceof iu.ImageUploadError && e.code === 'image_too_large' && e.status === 413, 'download too large');
});

test('task1: createImageUploader full flow keeps cookies off ImageX/storage and registers attachment', async () => {
  const calls = [];
  const uploader = iu.createImageUploader({ fetchImpl: fakeUploadFetch({}, calls), baseUrl: 'https://api.doubao.test', timeoutMs: 1000 });
  const cookie = 'sessionid=SECRET; passport_csrf_token=CSRF';
  const result = await uploader.upload({ cookie, image: { data: PNG, mimeType: 'image/png', filename: 'cat.png' } });

  assert.equal(result.uri, URI);
  assert.equal(typeof result.identifier, 'string');
  assert.ok(result.identifier.length > 0);
  assert.equal(result.filename, 'cat.png');
  assert.equal(result.mimeType, 'image/png');
  assert.equal(typeof result.width, 'number');
  assert.equal(typeof result.height, 'number');
  const expectedAttachment = iu.attachmentOf({ uri: result.uri, identifier: result.identifier, filename: result.filename, mimeType: result.mimeType, width: result.width, height: result.height });
  assert.deepEqual(result.attachment, expectedAttachment);
  assert.equal(result.attachment.image.image_ori.format, 'png');

  const byStage = {};
  for (const c of calls) {
    const st = stageOf(c.url);
    assert.notEqual(st, 'unknown', `unexpected upload request ${c.url}`);
    byStage[st] = c;
  }
  for (const st of ['prepare', 'apply', 'transfer', 'commit', 'register']) assert.ok(byStage[st], `missing stage ${st}`);

  assert.equal(getHeader(byStage.prepare.headers, 'cookie'), cookie, 'prepare_upload carries account cookie');
  assert.equal(getHeader(byStage.register.headers, 'cookie'), cookie, 'register carries account cookie');
  for (const st of ['apply', 'transfer', 'commit']) {
    assert.equal(getHeader(byStage[st].headers, 'cookie'), undefined, `stage ${st} must not send cookie`);
    const headerDump = JSON.stringify(byStage[st].headers instanceof Headers ? Object.fromEntries(byStage[st].headers) : byStage[st].headers);
    assert.equal(/sessionid=/.test(headerDump), false, `stage ${st} leaked sessionid header`);
  }
  assert.equal(byStage.apply.url.includes('Action=ApplyImageUpload'), true);
  assert.equal(byStage.apply.url.includes('Version=2018-08-01'), true);
  assert.equal(byStage.apply.url.includes('ServiceId=svc-1'), true);
  assert.equal(byStage.apply.url.includes('FileSize=16'), true);
  assert.equal(byStage.apply.url.includes('FileExtension=.png'), true);
  assert.match(String(getHeader(byStage.apply.headers, 'authorization') || ''), /^AWS4-HMAC-SHA256 /);
  assert.equal(getHeader(byStage.transfer.headers, 'authorization'), 'UPLOAD_AUTH_TOKEN');
  assert.equal(getHeader(byStage.transfer.headers, 'content-crc32'), iu.crc32Hex(PNG));
  const commitBody = typeof byStage.commit.body === 'string' ? byStage.commit.body : Buffer.isBuffer(byStage.commit.body) ? byStage.commit.body.toString('utf8') : String(byStage.commit.body || '');
  assert.ok(commitBody.includes('session-1'), 'commit body carries SessionKey');
  assert.match(String(getHeader(byStage.commit.headers, 'authorization') || ''), /^AWS4-HMAC-SHA256 /);
  assert.ok(getHeader(byStage.commit.headers, 'x-amz-date'));

  const regBody = typeof byStage.register.body === 'string' ? JSON.parse(byStage.register.body) : JSON.parse(String(byStage.register.body?.toString?.() || byStage.register.body));
  assert.equal(regBody.resource_list[0].uri, URI);
  assert.equal(regBody.resource_list[0].meta.image_meta.data.identifier, result.identifier);
  assert.equal(regBody.resource_list[0].meta.image_meta.data.md5, crypto.createHash('md5').update(PNG).digest('hex'));
});

test('task1: createImageUploader failure classification codes', async () => {
  await expectUploadError({ prepare: { __status: 401, body: {} } }, 'image_login_required', 401);
  await expectUploadError({ prepare: () => new Response(null, { status: 302, headers: { location: 'https://login.example.com' } }) }, 'image_login_required', 401);
  await expectUploadError({ prepare: () => jsonResponse({}, 429) }, 'image_rate_limited', 502);
  await expectUploadError({ prepare: { ResponseMetadata: {}, data: { upload_host: 'evil.example.com', upload_auth_token: { access_key: 'a', secret_key: 'b', session_token: 'c' }, service_id: 'svc-1' } } }, 'image_upload_failed');
  await expectUploadError({ transfer: { ResponseMetadata: {}, code: 5000 } }, 'image_transfer_failed');
  await expectUploadError({ commit: { ResponseMetadata: {}, Result: { Results: [{ UriStatus: 2001 }] } } }, 'image_commit_failed');
  await expectUploadError({ register: { ResponseMetadata: {}, data: {} } }, 'image_register_failed');
  await expectUploadError({ prepare: (_url, init) => waitAbort(init) }, 'image_timeout', 504);
});

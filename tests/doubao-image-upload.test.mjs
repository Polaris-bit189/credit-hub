import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  crc32Hex, allowedUploadHost, imagexQuery, signImagexRequest, attachmentOf, buildAttachmentBlock,
  parseImageDataUrl, resolveImageSource, createImageUploader, ImageUploadError,
  MAX_IMAGE_BYTES, IMAGE_UPLOAD_PATHS, IMAGE_MIME_TYPES,
} from '../doubao-proxy/image-upload.mjs';
import { IMAGE_MIME_TYPES as REQUEST_IMAGE_MIME_TYPES, MAX_IMAGE_BYTES as REQUEST_MAX_IMAGE_BYTES } from '../doubao-proxy/core/request.mjs';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');

function jsonResponse(status, obj) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
    text: async () => body,
    arrayBuffer: async () => Buffer.from(body),
  };
}
function bytesResponse(status, buf, contentType = 'image/png') {
  return {
    ok: status >= 200 && status < 300, status,
    headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? contentType : null) },
    text: async () => String(buf),
    arrayBuffer: async () => buf,
  };
}
function expectError(fn, code) {
  return assert.rejects(fn, (e) => {
    assert.ok(e instanceof ImageUploadError);
    if (code) assert.equal(e.code, code);
    assert.equal(typeof e.status, 'number');
    return true;
  });
}

test('image-upload: crc32 / host allowlist / imagex query', () => {
  assert.equal(crc32Hex(Buffer.from('123456789')), 'cbf43926');
  assert.equal(allowedUploadHost('imagex.bytedanceapi.com', { imagex: true }), 'https://imagex.bytedanceapi.com');
  assert.equal(allowedUploadHost('tos.volces.com'), 'https://tos.volces.com');
  assert.throws(() => allowedUploadHost('evil.com', { imagex: true }), ImageUploadError);
  assert.throws(() => allowedUploadHost('imagex.bytedanceapi.com.evil.com', { imagex: true }), ImageUploadError);
  assert.throws(() => allowedUploadHost('a/b@c:80'), ImageUploadError);
  assert.equal(imagexQuery({ b: '2', a: 'x y' }), 'a=x%20y&b=2');
});

test('image-upload: AWS4 签名确定性（固定时间/凭据的已知向量）', () => {
  const headers = signImagexRequest({
    method: 'GET',
    params: { Action: 'ApplyImageUpload', Version: '2018-08-01', ServiceId: 'svc-1', FileSize: '4', FileExtension: '.png', device_platform: 'web' },
    credentials: { access_key: 'AKTEST', secret_key: 'SECRETTEST', session_token: 'TOK' },
    body: Buffer.alloc(0),
    now: new Date('2024-01-02T03:04:05Z'),
  });
  assert.equal(headers['x-amz-date'], '20240102T030405Z');
  assert.equal(headers['x-amz-security-token'], 'TOK');
  assert.equal(headers['x-amz-content-sha256'], undefined);
  assert.equal(
    headers.Authorization,
    'AWS4-HMAC-SHA256 Credential=AKTEST/20240102/cn-north-1/imagex/aws4_request, SignedHeaders=x-amz-date;x-amz-security-token, Signature=5784b9ca07575df8393fe28d6e3b29a59c2051ddc92b130d879d64897007d044',
  );
  const withBody = signImagexRequest({
    method: 'POST', params: { Action: 'CommitImageUpload', Version: '2018-08-01', ServiceId: 'svc-1' },
    credentials: { access_key: 'AKTEST', secret_key: 'SECRETTEST', session_token: 'TOK' },
    body: Buffer.from('{"SessionKey":"s"}'), now: new Date('2024-01-02T03:04:05Z'),
  });
  assert.equal(withBody['x-amz-content-sha256'], crypto.createHash('sha256').update('{"SessionKey":"s"}').digest('hex'));
  assert.match(withBody.Authorization, /SignedHeaders=x-amz-content-sha256;x-amz-date;x-amz-security-token/);
});

test('image-upload: attachmentOf / buildAttachmentBlock 与上游附件协议同形', () => {
  const att = attachmentOf({ uri: 'tos/a.png', identifier: 'id1', filename: 'a.png', mimeType: 'image/png', width: 10, height: 20 });
  assert.deepEqual(att, {
    type: 1, identifier: 'id1',
    image: { name: 'a.png', uri: 'tos/a.png', image_ori: { url: '', width: 10, height: 20, format: 'png', url_formats: {} } },
    parse_state: 1, review_state: 1, upload_status: 1, progress: 100, src: '',
  });
  const blk = buildAttachmentBlock([att], { id: 'bid' });
  assert.equal(blk.block_type, 10052);
  assert.equal(blk.block_id, 'bid');
  assert.deepEqual(blk.content.attachment_block.attachments, [att]);
  assert.equal(blk.content.pc_event_block, '');
});

test('image-upload: data URL / 字节校验（类型、大小、魔数不符均拒绝）', () => {
  const good = parseImageDataUrl('data:image/png;base64,' + PNG.toString('base64'));
  assert.equal(good.mimeType, 'image/png');
  assert.ok(good.data.equals(PNG));
  assert.throws(() => parseImageDataUrl('data:image/svg+xml;base64,PHN2Zz4='), (e) => e.code === 'invalid_image_input');
  assert.throws(() => parseImageDataUrl('data:image/png;base64,AAAA'), (e) => e.code === 'invalid_image_input' && /不支持/.test(e.message));
  assert.throws(() => parseImageDataUrl('data:image/png;base64,' + PNG.toString('base64'), { maxBytes: 4 }), (e) => e.code === 'image_too_large');
  assert.equal(MAX_IMAGE_BYTES, 10 * 1024 * 1024);
});

test('image-upload: resolveImageSource 支持 base64 与 URL 下载（超时/状态/类型分类）', async () => {
  const fromB64 = await resolveImageSource({ type: 'base64', media_type: 'image/png', data: PNG.toString('base64') });
  assert.ok(fromB64.data.equals(PNG));
  const fromUrl = await resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => bytesResponse(200, PNG),
  });
  assert.equal(fromUrl.mimeType, 'image/png');
  await expectError(() => resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => bytesResponse(404, Buffer.from('nope'), 'text/plain'),
  }), 'image_download_failed');
  await expectError(() => resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; },
  }), 'image_timeout');
  await expectError(() => resolveImageSource({ type: 'url', url: 'ftp://example.com/a.png' }), 'invalid_image_input');
});

test('image-upload: 完整上传流程（prepare → apply → transfer → commit → register），Cookie 不泄漏给存储域名', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, method: init.method, headers: init.headers, body: init.body });
    if (u.includes(IMAGE_UPLOAD_PATHS.prepare)) {
      return jsonResponse(200, { ResponseMetadata: {}, data: { upload_host: 'imagex.bytedanceapi.com', service_id: 'svc-1', upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'TOK' } } });
    }
    if (u.startsWith('https://imagex.bytedanceapi.com/?') && init.method === 'GET') {
      return jsonResponse(200, { ResponseMetadata: {}, Result: { UploadAddress: { StoreInfos: [{ StoreUri: 'tos/abc.png', Auth: 'up-auth' }], UploadHosts: ['upload.byteimg.com'], SessionKey: 'sess-1' } } });
    }
    if (u.startsWith('https://upload.byteimg.com/upload/v1/')) return jsonResponse(200, { code: 2000 });
    if (u.startsWith('https://imagex.bytedanceapi.com/?') && init.method === 'POST') {
      return jsonResponse(200, { ResponseMetadata: {}, Result: { Results: [{ UriStatus: 2000 }] } });
    }
    if (u.includes(IMAGE_UPLOAD_PATHS.register)) {
      return jsonResponse(200, { ResponseMetadata: {}, data: { 'tos/abc.png': { resource_id: 'rid-1' } } });
    }
    throw new Error('unexpected ' + u);
  };
  const uploader = createImageUploader({ fetchImpl, now: () => new Date('2024-01-02T03:04:05Z'), uuid: () => '11111111-2222-3333-4444-555555555555' });
  const out = await uploader.upload({
    cookie: 'sessionid=secret; passport_csrf_token=csrf',
    image: { data: PNG, mimeType: 'image/png', filename: 'a.png' },
    queryParams: 'aid=1072024',
  });
  assert.equal(out.uri, 'tos/abc.png');
  assert.equal(out.identifier, '11111111222233334444555555555555');
  assert.equal(out.filename, 'a.png');
  assert.equal(out.attachment.image.uri, 'tos/abc.png');
  assert.equal(calls.length, 5);
  for (const c of calls) {
    if (c.url.includes('/alice/resource/')) {
      assert.equal(c.headers.cookie, 'sessionid=secret; passport_csrf_token=csrf');
      assert.equal(c.headers['x-tt-passport-csrf-token'], 'csrf');
    } else {
      assert.equal(c.headers.cookie, undefined, 'storage/imagex request must not carry cookie');
    }
  }
  const transfer = calls.find((c) => c.url.includes('/upload/v1/'));
  assert.equal(transfer.headers.Authorization, 'up-auth');
  assert.equal(transfer.headers['Content-CRC32'], crc32Hex(PNG));
  const register = calls.find((c) => c.url.includes(IMAGE_UPLOAD_PATHS.register));
  const regBody = JSON.parse(String(register.body));
  assert.equal(regBody.resource_list[0].uri, 'tos/abc.png');
  assert.equal(regBody.resource_list[0].meta.image_meta.data.identifier, out.identifier);
  assert.equal(regBody.resource_list[0].meta.image_meta.data.md5, crypto.createHash('md5').update(PNG).digest('hex'));
  const apply = calls.find((c) => c.url.startsWith('https://imagex.bytedanceapi.com/?') && c.method === 'GET');
  assert.match(apply.headers.Authorization, /^AWS4-HMAC-SHA256 Credential=AK\//);
});

test('image-upload: 失败分类（登录失效/限流/超时/传输拒绝/commit/register 缺字段/非法输入）', async () => {
  const baseUpload = (fetchImpl) => createImageUploader({ fetchImpl }).upload({
    cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' },
  });
  await expectError(() => baseUpload(async () => jsonResponse(401, { code: 1 })), 'image_login_required');
  await expectError(() => baseUpload(async () => jsonResponse(429, { code: 1 })), 'image_rate_limited');
  await expectError(() => baseUpload(async () => { const e = new Error('abort'); e.name = 'AbortError'; throw e; }), 'image_timeout');

  let n = 0;
  const stageFetch = (overrides) => async (url, init) => {
    const u = String(url);
    n += 1;
    if (u.includes(IMAGE_UPLOAD_PATHS.prepare)) {
      if (overrides.prepare) return overrides.prepare();
      return jsonResponse(200, { ResponseMetadata: {}, data: { upload_host: 'imagex.bytedanceapi.com', service_id: 'svc-1', upload_auth_token: { access_key: 'AK', secret_key: 'SK', session_token: 'TOK' } } });
    }
    if (u.startsWith('https://imagex.bytedanceapi.com/?') && init.method === 'GET') {
      if (overrides.apply) return overrides.apply();
      return jsonResponse(200, { ResponseMetadata: {}, Result: { UploadAddress: { StoreInfos: [{ StoreUri: 'tos/abc.png', Auth: 'up-auth' }], UploadHosts: ['upload.byteimg.com'], SessionKey: 'sess-1' } } });
    }
    if (u.startsWith('https://upload.byteimg.com/upload/v1/')) {
      if (overrides.transfer) return overrides.transfer();
      return jsonResponse(200, { code: 2000 });
    }
    if (u.startsWith('https://imagex.bytedanceapi.com/?') && init.method === 'POST') {
      if (overrides.commit) return overrides.commit();
      return jsonResponse(200, { ResponseMetadata: {}, Result: { Results: [{ UriStatus: 2000 }] } });
    }
    if (u.includes(IMAGE_UPLOAD_PATHS.register)) {
      if (overrides.register) return overrides.register();
      return jsonResponse(200, { ResponseMetadata: {}, data: { 'tos/abc.png': { resource_id: 'rid-1' } } });
    }
    throw new Error('unexpected ' + u);
  };
  const u1 = createImageUploader({ fetchImpl: stageFetch({ prepare: () => jsonResponse(200, { ResponseMetadata: {}, data: { upload_host: 'evil.com', upload_auth_token: {}, service_id: 's' } }) }) });
  await expectError(() => u1.upload({ cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' } }), 'image_upload_failed');
  const u2 = createImageUploader({ fetchImpl: stageFetch({ transfer: () => jsonResponse(200, { code: 4000 }) }) });
  await expectError(() => u2.upload({ cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' } }), 'image_transfer_failed');
  const u3 = createImageUploader({ fetchImpl: stageFetch({ commit: () => jsonResponse(200, { ResponseMetadata: {}, Result: { Results: [{ UriStatus: 500 }] } }) }) });
  await expectError(() => u3.upload({ cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' } }), 'image_commit_failed');
  const u4 = createImageUploader({ fetchImpl: stageFetch({ register: () => jsonResponse(200, { ResponseMetadata: {}, data: {} }) }) });
  await expectError(() => u4.upload({ cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' } }), 'image_register_failed');
  const u5 = createImageUploader({ fetchImpl: stageFetch({}) });
  await expectError(() => u5.upload({ cookie: 'sessionid=x', image: { data: Buffer.from('no'), mimeType: 'image/png', filename: 'a.png' } }), 'invalid_image_input');
  const u6 = createImageUploader({ fetchImpl: stageFetch({}), maxBytes: 1 });
  await expectError(() => u6.upload({ cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' } }), 'image_too_large');
});

async function settleWithin(promise, ms) {
  let timer;
  try {
    return await Promise.race([
      promise.then((value) => ({ state: 'fulfilled', value }), (error) => ({ state: 'rejected', error })),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ state: 'pending' }), ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

test('image-upload: resolveImageSource 响应体挂起时受 timeoutMs 约束，读体失败归为 image_download_failed', async () => {
  const hanging = await settleWithin(resolveImageSource({ type: 'url', url: 'https://example.com/hang.png' }, {
    timeoutMs: 30,
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'image/png' : null) },
      arrayBuffer: () => new Promise(() => {}),
    }),
  }), 1000);
  assert.notEqual(hanging.state, 'pending', '响应体挂起必须受 timeoutMs 约束');
  assert.equal(hanging.state, 'rejected');
  assert.ok(hanging.error instanceof ImageUploadError);
  assert.equal(hanging.error.code, 'image_timeout');
  assert.equal(hanging.error.status, 504);

  await assert.rejects(resolveImageSource({ type: 'url', url: 'https://example.com/a.png' }, {
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: () => 'image/png' },
      arrayBuffer: async () => { throw new TypeError('terminated'); },
    }),
  }), (e) => {
    assert.ok(e instanceof ImageUploadError);
    assert.equal(e.code, 'image_download_failed');
    assert.equal(e.status, 502);
    return true;
  });
});

test('image-upload: createImageUploader 响应体挂起受 timeoutMs 约束，读体失败保持 image_upload_failed', async () => {
  const uploader = createImageUploader({
    timeoutMs: 30,
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: () => new Promise(() => {}),
    }),
  });
  const hanging = await settleWithin(uploader.upload({
    cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' },
  }), 1000);
  assert.notEqual(hanging.state, 'pending', '响应体挂起必须受 timeoutMs 约束');
  assert.equal(hanging.state, 'rejected');
  assert.ok(hanging.error instanceof ImageUploadError);
  assert.equal(hanging.error.code, 'image_timeout');
  assert.equal(hanging.error.status, 504);

  const brokenUploader = createImageUploader({
    fetchImpl: async () => ({
      ok: true, status: 200,
      headers: { get: () => 'application/json' },
      text: async () => { throw new TypeError('terminated'); },
    }),
  });
  await assert.rejects(brokenUploader.upload({
    cookie: 'sessionid=x', image: { data: PNG, mimeType: 'image/png', filename: 'a.png' },
  }), (e) => {
    assert.ok(e instanceof ImageUploadError);
    assert.equal(e.code, 'image_upload_failed');
    assert.equal(e.status, 502);
    return true;
  });
});


test('image-upload: 图片类型/大小常量与嗅探由 core/request.mjs 单一提供', () => {
  assert.equal(MAX_IMAGE_BYTES, REQUEST_MAX_IMAGE_BYTES);
  assert.equal(IMAGE_MIME_TYPES, REQUEST_IMAGE_MIME_TYPES);
  assert.equal(Object.isFrozen(IMAGE_MIME_TYPES), true);
  assert.deepEqual([...IMAGE_MIME_TYPES], ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
});

test('image-upload: URL 图片拒绝私网/回环/链路本地地址、DNS 解析到私网及跳转到内网的重定向', async () => {
  const blocked = [
    'http://127.0.0.1/a.png',
    'http://localhost/a.png',
    'http://2130706433/a.png',
    'http://0x7f000001/a.png',
    'http://0177.0.0.1/a.png',
    'http://10.0.0.8/a.png',
    'http://172.16.0.1/a.png',
    'http://192.168.1.1/a.png',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/a.png',
    'http://[::ffff:127.0.0.1]/a.png',
    'http://[::ffff:10.0.0.1]/a.png',
    'http://[fc00::1]/a.png',
    'http://[fe80::1]/a.png',
    'http://[2001:db8::1]/a.png',
  ];
  for (const url of blocked) {
    let called = false;
    await expectError(() => resolveImageSource({ type: 'url', url }, {
      fetchImpl: async () => { called = true; return bytesResponse(200, PNG); },
    }), 'invalid_image_input');
    assert.equal(called, false, `${url} must not be fetched`);
  }

  let called = false;
  await expectError(() => resolveImageSource({ type: 'url', url: 'https://evil.example/a.png' }, {
    fetchImpl: async () => { called = true; return bytesResponse(200, PNG); },
    lookupImpl: async () => [{ address: '10.1.2.3', family: 4 }],
  }), 'invalid_image_input');
  assert.equal(called, false, 'DNS resolving to private address must not be fetched');

  let calls = 0;
  await expectError(() => resolveImageSource({ type: 'url', url: 'https://example.com/redirect.png' }, {
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: false, status: 302,
        headers: { get: (k) => (String(k).toLowerCase() === 'location' ? 'http://127.0.0.1/secret.png' : null) },
        arrayBuffer: async () => PNG,
      };
    },
  }), 'invalid_image_input');
  assert.equal(calls, 1, 'redirect target is rejected before fetching');

  const urls = [];
  const result = await resolveImageSource({ type: 'url', url: 'https://example.com/start.png' }, {
    fetchImpl: async (url) => {
      urls.push(String(url));
      if (urls.length === 1) {
        return {
          ok: false, status: 302,
          headers: { get: (k) => (String(k).toLowerCase() === 'location' ? '/final.png' : null) },
          arrayBuffer: async () => PNG,
        };
      }
      return bytesResponse(200, PNG);
    },
  });
  assert.equal(result.mimeType, 'image/png');
  assert.deepEqual(urls, ['https://example.com/start.png', 'https://example.com/final.png']);
});

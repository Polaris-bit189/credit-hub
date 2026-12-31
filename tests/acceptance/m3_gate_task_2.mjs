// Gate-Cmd: node --test tests/acceptance/m3_gate_task_2.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as request from '../../doubao-proxy/core/request.mjs';
import { validateAnthropicMessages, RequestValidationError } from '../../doubao-proxy/validate.mjs';
import { validateOpenAIChatRequest, decodeOpenAIChatRequest } from '../../doubao-proxy/core/openai-chat.mjs';
import { validateResponsesRequest, decodeResponsesRequest } from '../../doubao-proxy/core/responses.mjs';
import { buildCompletionPayload } from '../../doubao-proxy/direct-api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');
const SERVER = path.join(REPO, 'doubao-proxy', 'server.mjs');
const API_KEY = 'oracle-m3-task2-key';
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const PNG = Buffer.from(PNG_B64, 'base64');
const PNG2 = Buffer.concat([PNG, Buffer.from([1])]);
const PNG2_B64 = PNG2.toString('base64');
const GIF_BYTES = Buffer.from('47494638396101000100', 'hex');
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([16, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
const DATA_URL = `data:image/png;base64,${PNG_B64}`;
const DATA_URL2 = `data:image/png;base64,${PNG2_B64}`;
const HTTPS_URL = 'https://example.com/x.png';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-m3-task2-'));
  const port = await freePort();
  const cfgPath = path.join(dataDir, 'doubao-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ listen: `127.0.0.1:${port}`, apiKey: API_KEY, slots: 1, chatTimeoutMs: 3000 }), 'utf8');
  let stderr = '';
  const proc = spawn(process.execPath, [SERVER], {
    env: { ...process.env, DOUBAO_PROXY_CONFIG: cfgPath, DOUBAO_PROXY_DATA: dataDir },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', (d) => { stderr += String(d); });
  const base = `http://127.0.0.1:${port}`;
  const t0 = Date.now();
  for (;;) {
    if (proc.exitCode !== null) { fs.rmSync(dataDir, { recursive: true, force: true }); throw new Error(`server exited: ${stderr}`); }
    try { const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1000) }); if (r.ok) break; } catch {}
    if (Date.now() - t0 > 15000) { try { proc.kill(); } catch {}; fs.rmSync(dataDir, { recursive: true, force: true }); throw new Error(`health timeout: ${stderr}`); }
    await new Promise((r) => setTimeout(r, 100));
  }
  return {
    base, dataDir,
    stop: async () => {
      if (proc.exitCode === null) {
        try { proc.kill(); } catch {}
        await new Promise((resolve) => { const t = setTimeout(resolve, 3000); t.unref?.(); proc.once('exit', () => { clearTimeout(t); resolve(); }); });
      }
      try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    },
  };
}

async function req(url, { timeout = 6000, ...opts } = {}) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeout) });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

test('task2: canonical image helpers (mime sniff, base64 decode, url source, fingerprint, collect)', () => {
  assert.equal(Object.isFrozen(request.IMAGE_MIME_TYPES), true);
  assert.deepEqual([...request.IMAGE_MIME_TYPES], ['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
  assert.equal(request.MAX_IMAGE_BYTES, 10 * 1024 * 1024);

  assert.equal(request.sniffImageMime(PNG), 'image/png');
  assert.equal(request.sniffImageMime(Buffer.from('ffd8ffe000104a464946', 'hex')), 'image/jpeg');
  assert.equal(request.sniffImageMime(GIF_BYTES), 'image/gif');
  assert.equal(request.sniffImageMime(WEBP_BYTES), 'image/webp');
  assert.equal(request.sniffImageMime(Buffer.from('AAAA')), '');

  const dec = request.decodeImageBase64('image/png', PNG_B64);
  assert.equal(dec.ok, true);
  assert.equal(dec.buffer.equals(PNG), true);
  assert.deepEqual(dec.source, { type: 'base64', media_type: 'image/png', data: PNG_B64 });
  for (const [mime, b64] of [['image/png', 'AAAA'], ['image/svg+xml', PNG_B64], ['image/jpeg', PNG_B64], ['image/png', '']]) {
    const bad = request.decodeImageBase64(mime, b64);
    assert.equal(bad.ok, false, `bad ${mime}/${b64.slice(0, 8)} rejected`);
    assert.equal(typeof bad.message, 'string');
    assert.ok(bad.message.length > 0);
  }

  const fromHttps = request.imageSourceFromUrl(HTTPS_URL);
  assert.deepEqual(fromHttps, { ok: true, source: { type: 'url', url: HTTPS_URL } });
  const fromHttp = request.imageSourceFromUrl('http://example.com/a.jpg');
  assert.equal(fromHttp.ok, true);
  const fromData = request.imageSourceFromUrl(DATA_URL);
  assert.deepEqual(fromData, { ok: true, source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } });
  for (const bad of ['ftp://x/a.png', 'file:///a.png', 'data:image/png;base64,AAAA', 'data:image/svg+xml;base64,AAAA']) {
    const r = request.imageSourceFromUrl(bad);
    assert.equal(r.ok, false, `bad url ${bad}`);
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
  }

  assert.equal(request.validateAnthropicImageSource({ type: 'base64', media_type: 'image/png', data: PNG_B64 }).ok, true);
  assert.equal(request.validateAnthropicImageSource({ type: 'url', url: HTTPS_URL }).ok, true);
  for (const bad of [
    { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    { type: 'base64', media_type: 'image/svg+xml', data: PNG_B64 },
    { type: 'url', url: 'ftp://x/a.png' },
    { type: 'url', url: 'javascript:alert(1)' },
  ]) {
    const r = request.validateAnthropicImageSource(bad);
    assert.equal(r.ok, false, `bad source ${JSON.stringify(bad)}`);
    assert.equal(typeof r.message, 'string');
    assert.ok(r.message.length > 0);
  }

  const imgA = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } };
  const imgB = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG2_B64 } };
  const msgs = [
    { role: 'user', content: 'hello' },
    { role: 'user', content: [{ type: 'text', text: 'look' }, imgA] },
  ];
  assert.equal(request.messagesHaveImages(msgs), true);
  assert.equal(request.messagesHaveImages([{ role: 'user', content: 'hello' }]), false);
  assert.equal(request.collectImageBlocks(msgs).length, 1);
  assert.deepEqual(request.collectImageBlocks([{ role: 'user', content: [{ type: 'text', text: 'x' }] }]), []);
  const fpA = request.imageFingerprint(imgA);
  assert.match(fpA, /^[0-9a-f]{16}$/);
  assert.equal(request.imageFingerprint(imgA), fpA);
  assert.notEqual(request.imageFingerprint(imgB), fpA);
});

test('task2: three protocols accept valid images and decode to canonical image blocks', () => {
  const anth = {
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
        { type: 'image', source: { type: 'url', url: HTTPS_URL } },
      ],
    }],
  };
  assert.equal(validateAnthropicMessages(anth), anth);
  const decodedAnth = request.decodeAnthropicRequest(anth);
  const aBlocks = decodedAnth.messages[0].content.filter((b) => b.type === 'image');
  assert.equal(aBlocks.length, 2);
  assert.deepEqual(aBlocks[0].source, { type: 'base64', media_type: 'image/png', data: PNG_B64 });
  assert.deepEqual(aBlocks[1].source, { type: 'url', url: HTTPS_URL });

  const chat = {
    model: 'm',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      { role: 'user', content: [{ type: 'text', text: 'look ' }, { type: 'image_url', image_url: { url: DATA_URL } }, { type: 'text', text: ' tail' }] },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: HTTPS_URL } }] },
      { role: 'user', content: [{ type: 'image_url', image_url: DATA_URL2 }] },
    ],
  };
  assert.equal(validateOpenAIChatRequest(chat), chat);
  const decodedChat = decodeOpenAIChatRequest(chat);
  assert.deepEqual(decodedChat.messages[0].content, [{ type: 'text', text: 'ab' }]);
  assert.deepEqual(decodedChat.messages[1].content, [
    { type: 'text', text: 'look ' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
    { type: 'text', text: ' tail' },
  ]);
  assert.deepEqual(decodedChat.messages[2].content, [{ type: 'image', source: { type: 'url', url: HTTPS_URL } }]);
  assert.deepEqual(decodedChat.messages[3].content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG2_B64 } }]);

  const resp = {
    model: 'm',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }, { type: 'input_image', image_url: DATA_URL }] },
      { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: { url: HTTPS_URL } }] },
    ],
  };
  assert.equal(validateResponsesRequest(resp), resp);
  const decodedResp = decodeResponsesRequest(resp);
  assert.deepEqual(decodedResp.messages[0].content, [
    { type: 'text', text: 'look' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } },
  ]);
  assert.deepEqual(decodedResp.messages[1].content, [{ type: 'image', source: { type: 'url', url: HTTPS_URL } }]);
});

test('task2: invalid images rejected by all three protocols with error.param and 图片 message', () => {
  // Anthropic: 假字节 / 非白名单 mime / 非 http(s) URL，param = messages.<i>.content.<j>.type
  for (const source of [
    { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    { type: 'base64', media_type: 'image/svg+xml', data: PNG_B64 },
    { type: 'url', url: 'ftp://x/a.png' },
  ]) {
    assert.throws(
      () => validateAnthropicMessages({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source }] }] }),
      (e) => e instanceof RequestValidationError && e.param === 'messages.0.content.0.type' && /图片/.test(e.message) && /不支持/.test(e.message),
      `anthropic rejects ${JSON.stringify(source)}`,
    );
  }

  // OpenAI Chat: 假 data URL / 非白名单 mime / 非 http(s) URL
  for (const url of ['data:image/png;base64,AAAA', 'data:image/svg+xml;base64,AAAA', 'ftp://x/a.png']) {
    assert.throws(
      () => validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url } }] }] }),
      (e) => e instanceof RequestValidationError && /image_url/.test(String(e.param)) && /图片/.test(e.message),
      `chat rejects ${url}`,
    );
  }

  // Responses: 假 data URL / 非白名单 mime / 非 http(s) URL
  for (const url of ['data:image/png;base64,AAAA', 'data:image/bmp;base64,AAAA', 'ftp://x/a.png']) {
    assert.throws(
      () => validateResponsesRequest({ model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: url }] }] }),
      (e) => e instanceof RequestValidationError && /image_url/.test(String(e.param)) && /图片/.test(e.message),
      `responses rejects ${url}`,
    );
  }
});

test('task2: buildCompletionPayload attachments unshift block_type 10052 attachment_block', () => {
  const base = { text: 'hello', model: { id: 'm' }, device: { deviceId: '1' }, now: 1, uuid: () => 'uuid-fixed' };
  const plain = buildCompletionPayload(base);
  assert.equal(plain.messages[0].content_block.length, 1);
  assert.equal(plain.messages[0].content_block[0].block_type, 10000);
  assert.equal(plain.messages[0].content_block[0].content.text_block.text, 'hello');

  const emptyAtt = buildCompletionPayload({ ...base, attachments: [] });
  assert.equal(emptyAtt.messages[0].content_block.length, 1);
  assert.equal(emptyAtt.messages[0].content_block[0].block_type, 10000);

  const attachments = [{ type: 1, identifier: 'id-1', image: { name: 'a.png', uri: 'tos://u' } }];
  const withAtt = buildCompletionPayload({ ...base, attachments });
  const blocks = withAtt.messages[0].content_block;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].block_type, 10052);
  assert.equal(typeof blocks[0].block_id, 'string');
  assert.ok(blocks[0].block_id.length > 0);
  assert.equal(blocks[0].parent_id, '');
  assert.deepEqual(blocks[0].meta_info, []);
  assert.deepEqual(blocks[0].extra_info, {});
  assert.deepEqual(blocks[0].append_fields, []);
  assert.deepEqual(blocks[0].content, { attachment_block: { attachments }, pc_event_block: '' });
  assert.equal(blocks[1].block_type, 10000);
  assert.equal(blocks[1].content.text_block.text, 'hello');
});

test('task2 seam: isolated server accepts valid images (non-400) and rejects invalid images 400', async () => {
  const srv = await startServer();
  try {
    const post = (p, body, key = API_KEY) => req(`${srv.base}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
      body: JSON.stringify(body),
    });

    // Anthropic: 合法 base64 PNG 走通道（隔离未登录 → 502）；假字节 400
    const anthOk = await post('/v1/messages', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }] }] });
    assert.equal(anthOk.status, 502, `anthropic valid image status=${anthOk.status}`);
    assert.equal(anthOk.json?.type, 'error');

    const anthBad = await post('/v1/messages', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] });
    assert.equal(anthBad.status, 400);
    assert.equal(anthBad.json?.error?.param, 'messages.0.content.0.type');
    assert.match(anthBad.json?.error?.message || '', /图片/);
    assert.match(anthBad.json?.error?.message || '', /不支持/);

    // ACP Task 通道带图片必须明确拒绝（不得静默丢图）
    const acp = await post('/v1/messages', {
      model: 'm',
      tools: [{ name: 'f', input_schema: { type: 'object' } }],
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } }] }],
    });
    assert.equal(acp.status, 400, `acp image status=${acp.status}`);
    assert.equal(acp.json?.error?.type, 'invalid_request_error');
    assert.equal(acp.json?.error?.code, 'images_not_supported');
    assert.match(acp.json?.error?.message || '', /图片/);
    assert.match(acp.json?.error?.message || '', /不支持/);

    // OpenAI Chat: 合法 data URL → 502；非法 ftp/data → 400 且 param 含 image_url
    const chatOk = await post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: DATA_URL } }] }] });
    assert.equal(chatOk.status, 502, `chat valid image status=${chatOk.status}`);
    const chatBad = await post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'ftp://x/a.png' } }] }] });
    assert.equal(chatBad.status, 400);
    assert.match(String(chatBad.json?.error?.param || ''), /image_url/);
    assert.match(chatBad.json?.error?.message || '', /图片/);

    // OpenAI Responses: 合法 data URL → 502；非法假字节 → 400 且 param 含 image_url
    const respOk = await post('/v1/responses', { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: DATA_URL }] }], store: false });
    assert.equal(respOk.status, 502, `responses valid image status=${respOk.status}`);
    const respBad = await post('/v1/responses', { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,AAAA' }] }], store: false });
    assert.equal(respBad.status, 400);
    assert.match(String(respBad.json?.error?.param || ''), /image_url/);
    assert.match(respBad.json?.error?.message || '', /图片/);
  } finally {
    await srv.stop();
  }
});

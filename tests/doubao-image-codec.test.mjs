import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RequestValidationError,
  messagesHaveImages, collectImageBlocks, imageFingerprint, decodeImageBase64, imageSourceFromUrl,
  anthropicToDoubaoPrompt, renderMessageText,
} from '../doubao-proxy/messages-format.mjs';
import { validateAnthropicMessages } from '../doubao-proxy/validate.mjs';
import { validateOpenAIChatRequest, decodeOpenAIChatRequest } from '../doubao-proxy/core/openai-chat.mjs';
import { validateResponsesRequest, decodeResponsesRequest } from '../doubao-proxy/core/responses.mjs';
import { buildCompletionPayload } from '../doubao-proxy/direct-api.js';
import { hashMessages } from '../doubao-proxy/acp-runner.js';

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const DATA_URL = 'data:image/png;base64,' + PNG_B64;
const IMG_BLOCK = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } };
const URL_BLOCK = { type: 'image', source: { type: 'url', url: 'https://example.com/a.png' } };

test('image codec: canonical helpers (sniff/mime/fingerprint/collect)', () => {
  const ok = decodeImageBase64('image/png', PNG_B64);
  assert.equal(ok.ok, true);
  assert.equal(ok.source.type, 'base64');
  assert.equal(decodeImageBase64('image/png', 'AAAA').ok, false);
  assert.match(decodeImageBase64('image/png', 'AAAA').message, /不支持/);
  assert.match(decodeImageBase64('image/png', 'AAAA').message, /图片/);
  assert.equal(imageSourceFromUrl('https://example.com/a.png').source.type, 'url');
  assert.equal(imageSourceFromUrl(DATA_URL).source.media_type, 'image/png');
  assert.equal(imageSourceFromUrl('ftp://x/a.png').ok, false);
  assert.equal(messagesHaveImages([{ role: 'user', content: [IMG_BLOCK] }]), true);
  assert.equal(messagesHaveImages([{ role: 'user', content: [{ type: 'text', text: 'x' }] }]), false);
  assert.equal(collectImageBlocks([{ role: 'user', content: [IMG_BLOCK] }]).length, 1);
  assert.notEqual(imageFingerprint(IMG_BLOCK), imageFingerprint({ type: 'image', source: { type: 'url', url: 'https://example.com/b.png' } }));
});

test('image codec: Anthropic validate 接受合法图片、拒绝非法数据（param .type、消息含图片/不支持）', () => {
  const good = { model: 'x', messages: [{ role: 'user', content: [IMG_BLOCK, URL_BLOCK] }] };
  assert.equal(validateAnthropicMessages(good), good);
  for (const bad of [
    { model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }] }] },
    { model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/svg+xml', data: 'AAAA' } }] }] },
    { model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'file', id: 'f1' } }] }] },
    { model: 'x', messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'ftp://x/a.png' } }] }] },
  ]) {
    assert.throws(() => validateAnthropicMessages(bad), (e) => {
      assert.ok(e instanceof RequestValidationError);
      assert.equal(e.param, 'messages.0.content.0.type');
      assert.match(e.message, /不支持/);
      assert.match(e.message, /图片/);
      return true;
    });
  }
});

test('image codec: OpenAI Chat 接受 image_url（URL/data URL），canonical 保留图片块与顺序；纯文本行为不变', () => {
  const body = {
    model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: DATA_URL } }, { type: 'text', text: '并解释' }] }],
  };
  validateOpenAIChatRequest(body);
  const c = decodeOpenAIChatRequest(body);
  assert.equal(c.messages.length, 1);
  assert.deepEqual(c.messages[0].content.map((b) => b.type), ['text', 'image', 'text']);
  assert.deepEqual(c.messages[0].content[0], { type: 'text', text: '看图' });
  assert.deepEqual(c.messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } });
  const urlCase = decodeOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] });
  assert.deepEqual(urlCase.messages[0].content, [URL_BLOCK]);
  // 纯文本数组仍合并为单 text 块
  const plain = decodeOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }] });
  assert.deepEqual(plain.messages[0].content, [{ type: 'text', text: 'ab' }]);
  assert.throws(() => validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'ftp://x/a.png' } }] }] }), (e) => {
    assert.ok(e instanceof RequestValidationError);
    assert.ok(String(e.param).includes('messages.0.content.0.image_url'));
    assert.match(e.message, /图片/);
    return true;
  });
  assert.throws(() => validateOpenAIChatRequest({ model: 'm', messages: [{ role: 'assistant', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] }] }), RequestValidationError);
});

test('image codec: Responses 接受 input_image（data URL/URL），canonical 保留图片块；纯文本行为不变', () => {
  const body = {
    model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: DATA_URL }] }],
  };
  validateResponsesRequest(body);
  const c = decodeResponsesRequest(body);
  assert.deepEqual(c.messages[0].content[0], { type: 'text', text: '看图' });
  assert.deepEqual(c.messages[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG_B64 } });
  const urlCase = decodeResponsesRequest({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://example.com/i.png' }] }] });
  assert.deepEqual(urlCase.messages[0].content, [{ type: 'image', source: { type: 'url', url: 'https://example.com/i.png' } }]);
  assert.throws(() => validateResponsesRequest({ model: 'm', input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'ftp://x/i.png' }] }] }), (e) => {
    assert.ok(e instanceof RequestValidationError);
    assert.ok(String(e.param).includes('input.0.content.0.image_url'));
    assert.match(e.message, /图片/);
    return true;
  });
  // 字符串输入保持不变
  const c2 = decodeResponsesRequest({ model: 'm', input: 'hi' });
  assert.deepEqual(c2.messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
});

test('image codec: 提示词渲染 [图片]，复用哈希区分不同图片', () => {
  const payloadA = { model: 'm', messages: [{ role: 'user', content: [IMG_BLOCK, { type: 'text', text: 'hi' }] }] };
  const payloadB = { model: 'm', messages: [{ role: 'user', content: [URL_BLOCK, { type: 'text', text: 'hi' }] }] };
  assert.match(anthropicToDoubaoPrompt(payloadA), /\[图片\]/);
  assert.match(renderMessageText(payloadA.messages[0]), /\[image:/);
  assert.notDeepEqual(hashMessages(payloadA.messages), hashMessages(payloadB.messages));
  assert.deepEqual(hashMessages(payloadA.messages), hashMessages(payloadA.messages));
});

test('image codec: buildCompletionPayload 附 attachment_block（block_type 10052），无附件时保持旧结构', () => {
  const att = { type: 1, identifier: 'id1', image: { name: 'a.png', uri: 'tos/a.png', image_ori: { url: '', width: 0, height: 0, format: 'png', url_formats: {} } }, parse_state: 1, review_state: 1, upload_status: 1, progress: 100, src: '' };
  const p = buildCompletionPayload({ text: 'hi', model: { id: 'm1' }, now: 1, uuid: () => '00000000-0000-0000-0000-000000000000', attachments: [att] });
  assert.equal(p.messages[0].content_block.length, 2);
  assert.equal(p.messages[0].content_block[0].block_type, 10052);
  assert.deepEqual(p.messages[0].content_block[0].content.attachment_block.attachments, [att]);
  assert.equal(p.messages[0].content_block[1].block_type, 10000);
  assert.equal(p.messages[0].content_block[1].content.text_block.text, 'hi');
  const plain = buildCompletionPayload({ text: 'hi', model: { id: 'm1' }, now: 1, uuid: () => '00000000-0000-0000-0000-000000000000' });
  assert.equal(plain.messages[0].content_block.length, 1);
});

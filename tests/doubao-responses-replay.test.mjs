import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createResponseStore, ResponseStoreError, REPLAY_KEY_FILE, REPLAY_TTL_MS } from '../doubao-proxy/responses-store.mjs';
import { decodeResponsesRequest, createResponsesSink } from '../doubao-proxy/core/responses.mjs';
import { RequestValidationError } from '../doubao-proxy/core/request.mjs';

function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-replay-test-')); }
function fakeRes() {
  const chunks = [];
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false, headers: {}, socket: { setNoDelay() {} },
    writeHead(status, headers) { res.statusCode = status; res.headersSent = true; res.headers = headers || {}; },
    setHeader(k, v) { res.headers[k] = v; }, getHeader(k) { return res.headers[k]; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk != null) chunks.push(String(chunk)); res.writableEnded = true; },
    text() { return chunks.join(''); },
  };
  return res;
}

test('replay: encode/decode 往返、密钥文件 32 字节、owner/model/kind/篡改/过期拒绝', () => {
  const dir = tmpDir();
  try {
    assert.equal(REPLAY_TTL_MS, 24 * 3600 * 1000);
    let t = 100000;
    const store = createResponseStore({ dataDir: dir, now: () => t, replayTtlMs: 1000 });
    const messages = [{ role: 'user', content: [{ type: 'text', text: '摘要' }] }];
    const token = store.encode('owner', 'm1', messages, { kind: 'compaction' });
    assert.equal(typeof token, 'string');
    const keyFile = path.join(dir, REPLAY_KEY_FILE);
    assert.equal(fs.statSync(keyFile).size, 32);
    assert.deepEqual(store.decode('owner', 'm1', { type: 'compaction', encrypted_content: token }), messages);
    assert.throws(() => store.decode('owner', 'm1', { type: 'reasoning', encrypted_content: token }), (e) => e instanceof ResponseStoreError && e.code === 'invalid_replay_token');
    assert.throws(() => store.decode('other', 'm1', { type: 'compaction', encrypted_content: token }), (e) => e.code === 'invalid_replay_token');
    assert.throws(() => store.decode('owner', 'm2', { type: 'compaction', encrypted_content: token }), (e) => e.code === 'invalid_replay_token');
    const bad = token.slice(0, 10) + (token[10] === 'A' ? 'B' : 'A') + token.slice(11);
    assert.throws(() => store.decode('owner', 'm1', { type: 'compaction', encrypted_content: bad }), (e) => e.code === 'invalid_replay_token');
    t += 2000;
    assert.throws(() => store.decode('owner', 'm1', { type: 'compaction', encrypted_content: token }), (e) => e.code === 'invalid_replay_token');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay: sealReasoning 深拷贝封装、不覆盖已有、无文本跳过', () => {
  const dir = tmpDir();
  try {
    const store = createResponseStore({ dataDir: dir });
    const resp = {
      id: 'resp_1', model: 'm1',
      output: [
        { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: '想' }], content: [{ type: 'reasoning_text', text: '想' }] },
        { id: 'rs_2', type: 'reasoning', summary: [], content: [] },
        { id: 'msg_1', type: 'message', content: [{ type: 'output_text', text: '答' }] },
      ],
    };
    const sealed = store.sealReasoning('owner', resp);
    assert.equal(typeof sealed.output[0].encrypted_content, 'string');
    assert.equal(sealed.output[1].encrypted_content, undefined);
    assert.equal(sealed.output[2].encrypted_content, undefined);
    assert.equal(resp.output[0].encrypted_content, undefined);
    const decoded = store.decode('owner', 'm1', { type: 'reasoning', encrypted_content: sealed.output[0].encrypted_content });
    assert.equal(decoded[0].content[0].type, 'thinking');
    assert.equal(decoded[0].content[0].thinking, '想');
    const sealed2 = store.sealReasoning('owner', sealed);
    assert.equal(sealed2.output[0].encrypted_content, sealed.output[0].encrypted_content);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay: decodeResponsesRequest 支持 previousMessages / compaction / reasoning / include 白名单', () => {
  const dir = tmpDir();
  try {
    const store = createResponseStore({ dataDir: dir });
    const comp = store.encode('o', 'm1', [{ role: 'user', content: [{ type: 'text', text: '[历史压缩摘要]\nS' }] }], { kind: 'compaction' });
    const rsToken = store.encode('o', 'm1', [{ role: 'assistant', content: [{ type: 'thinking', thinking: '想', signature: '' }] }], { kind: 'reasoning' });
    const decodeReplay = (item) => store.decode('o', 'm1', item);
    const prev = [{ role: 'user', content: [{ type: 'text', text: '旧' }] }, { role: 'assistant', content: [{ type: 'text', text: '答' }] }];
    const c = decodeResponsesRequest({ model: 'm1', input: '新问题', include: ['reasoning.encrypted_content'], previous_response_id: 'resp_old' }, { previousMessages: prev, decodeReplay });
    assert.equal(c.includeEncryptedReasoning, true);
    assert.equal(c.__previousMessages.length, 2);
    assert.equal(c.messages.length, 3);
    assert.equal(c.messages[0].content[0].text, '旧');
    assert.equal(c.messages[2].content[0].text, '新问题');
    const c2 = decodeResponsesRequest({ model: 'm1', input: [{ type: 'compaction', encrypted_content: comp }, { role: 'user', content: '继续' }] }, { decodeReplay });
    assert.match(c2.messages[0].content[0].text, /\[历史压缩摘要\]/);
    assert.equal(c2.messages[1].content[0].text, '继续');
    assert.equal(c2.includeEncryptedReasoning, false);
    assert.throws(
      () => decodeResponsesRequest({ model: 'm1', input: [{ type: 'compaction', encrypted_content: 'bad' }] }, { decodeReplay }),
      (e) => e instanceof RequestValidationError && e.code === 'invalid_compaction',
    );
    const c3 = decodeResponsesRequest({ model: 'm1', input: [{ type: 'reasoning', encrypted_content: rsToken }] }, { decodeReplay });
    assert.equal(c3.messages[0].content[0].thinking, '想');
    assert.throws(
      () => decodeResponsesRequest({ model: 'm1', input: [{ type: 'reasoning', encrypted_content: 'bad' }] }, { decodeReplay }),
      (e) => e instanceof RequestValidationError && e.code === 'invalid_replay_token',
    );
    assert.throws(() => decodeResponsesRequest({ model: 'm1', input: 'hi', include: ['nope'] }), (e) => e.code === 'unsupported_parameter' && e.param === 'include');
    assert.throws(() => decodeResponsesRequest({ model: 'm1', input: 'hi', previous_response_id: '' }), (e) => e.param === 'previous_response_id');
    assert.throws(() => decodeResponsesRequest({ model: 'm1', input: [{ type: 'compaction', encrypted_content: '' }] }), (e) => e.param === 'input.0.encrypted_content');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('replay: 流式 onFinish 封装后 response.completed 的 reasoning 项带 encrypted_content', () => {
  const dir = tmpDir();
  try {
    const store = createResponseStore({ dataDir: dir });
    const res = fakeRes();
    const sink = createResponsesSink(res, {
      request: { model: 'm1', stream: true, __raw: { include: ['reasoning.encrypted_content'] } },
      onFinish: (r) => store.sealReasoning('o', r),
    });
    sink.thinking('想');
    sink.finish({ stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } });
    const blocks = res.text().split('\n\n').filter(Boolean);
    const lastBlock = blocks[blocks.length - 1];
    const data = JSON.parse(lastBlock.split('\n').find((l) => l.startsWith('data: ')).slice(6));
    assert.equal(data.type, 'response.completed');
    assert.equal(data.response.output[0].type, 'reasoning');
    assert.equal(typeof data.response.output[0].encrypted_content, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

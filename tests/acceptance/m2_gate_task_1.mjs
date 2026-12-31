// Gate-Cmd: node --test tests/acceptance/m2_gate_task_1.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as request from '../../doubao-proxy/core/request.mjs';
import * as mf from '../../doubao-proxy/messages-format.mjs';
import { RequestValidationError as ValidateErr } from '../../doubao-proxy/validate.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..', '..');

function fakeRes() {
  const headers = {};
  const chunks = [];
  const res = {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers,
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete headers[String(k).toLowerCase()]; },
    writeHead(status, h = {}) { res.statusCode = status; for (const [k, v] of Object.entries(h)) headers[String(k).toLowerCase()] = v; res.headersSent = true; },
    write(chunk) { res.headersSent = true; chunks.push(String(chunk)); },
    end(chunk) { if (chunk !== undefined && chunk !== null) chunks.push(String(chunk)); res.headersSent = true; res.writableEnded = true; },
  };
  res.text = () => chunks.join('');
  return res;
}

function parseSse(text) {
  return text.split('\n\n').filter((f) => f.trim() !== '').map((frame) => {
    const m = /^event: ([^\n]+)\ndata: (.+)$/s.exec(frame.trim());
    assert.ok(m, `bad SSE frame: ${frame.slice(0, 120)}`);
    return { event: m[1], data: JSON.parse(m[2]) };
  });
}

function importSpecifiersOf(src) {
  const specs = [];
  for (const re of [
    /(?:^|\n)\s*(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const m of src.matchAll(re)) specs.push(m[1]);
  }
  return specs;
}

test('task1: exports preserved, PROTOCOLS frozen, messages-format re-exports and RequestValidationError identity', () => {
  assert.deepEqual(request.PROTOCOLS, {
    ANTHROPIC: 'anthropic',
    OPENAI_CHAT: 'openai-chat',
    OPENAI_RESPONSES: 'openai-responses',
  });
  assert.equal(Object.isFrozen(request.PROTOCOLS), true);

  const oldExports = [
    'DOUBAO_INPUT_CHAR_LIMIT', 'DOUBAO_CLI_OVERHEAD_RESERVE', 'HARNESS_FRAMING', 'TOOL_FORCE_FIRST_TURN', 'TOOL_PROTOCOL_TEXT',
    'anthropicToAcpPrompt', 'systemTextOf', 'renderMessageText', 'buildAcpPrompt', 'trimForCharBudget',
    'anthropicToDoubaoPrompt', 'renderChatDelta', 'extractJsonValues', 'doubaoTextToAnthropicBlocks',
  ];
  for (const name of oldExports) {
    assert.equal(Object.prototype.hasOwnProperty.call(request, name), true, `core/request missing ${name}`);
    assert.equal(Object.prototype.hasOwnProperty.call(mf, name), true, `messages-format missing ${name}`);
  }
  assert.equal(request.DOUBAO_INPUT_CHAR_LIMIT, 262144);
  assert.equal(request.DOUBAO_CLI_OVERHEAD_RESERVE, 16000);
  assert.equal(mf.anthropicToDoubaoPrompt, request.anthropicToDoubaoPrompt);
  assert.equal(mf.doubaoTextToAnthropicBlocks, request.doubaoTextToAnthropicBlocks);

  assert.equal(typeof request.RequestValidationError, 'function');
  assert.equal(ValidateErr, request.RequestValidationError);
  const err = new request.RequestValidationError('msg');
  assert.equal(err instanceof Error, true);
  assert.equal(err.name, 'RequestValidationError');
  assert.equal(err.message, 'msg');
  assert.equal(err.param, '');
  assert.equal(err.code, 'invalid_request');
});

test('task1: createCanonicalRequest shape, decodeAnthropicRequest, canonicalEffort and blocksText', () => {
  const messages = [{ role: 'user', content: 'hi' }];
  const tools = [{ name: 'f', input_schema: { type: 'object' } }];
  const raw = { model: 'm', messages };
  const c = request.createCanonicalRequest({
    protocol: 'openai-chat', model: 'm', system: 'sys', messages, tools, stream: true,
    maxTokens: 128, effort: 'high', raw,
  });
  assert.equal(c.protocol, 'openai-chat');
  assert.equal(c.model, 'm');
  assert.equal(c.system, 'sys');
  assert.equal(c.messages, messages);
  assert.equal(c.tools, tools);
  assert.equal(c.stream, true);
  assert.equal(c.max_tokens, 128);
  assert.deepEqual(c.metadata, { effort: 'high' });
  assert.deepEqual(c.thinking, { type: 'enabled' });
  assert.equal(c.__raw, raw);
  assert.equal(c.effort, undefined);

  const low = request.createCanonicalRequest({ effort: 'low' });
  assert.deepEqual(low.thinking, { type: 'disabled' });
  assert.equal(Object.prototype.hasOwnProperty.call(low, 'max_tokens'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(low, 'metadata'), false);
  const bare = request.createCanonicalRequest({});
  assert.deepEqual(bare.thinking, { type: 'disabled' });

  const anthropic = request.decodeAnthropicRequest({ model: 'm', messages, max_tokens: 9 });
  assert.equal(anthropic.protocol, 'anthropic');
  assert.equal(anthropic.model, 'm');
  assert.equal(anthropic.messages, messages);
  assert.equal(anthropic.max_tokens, 9);

  assert.equal(request.canonicalEffort({ metadata: { effort: 'high' } }), 'high');
  assert.equal(request.canonicalEffort({}), '');
  assert.equal(request.canonicalEffort(null), '');

  const blocks = [
    { type: 'text', text: 'hello' },
    { type: 'thinking', thinking: 'think' },
    { type: 'text', text: 'world' },
    { type: 'tool_use', id: 't1', name: 'f', input: {} },
  ];
  assert.equal(request.blocksText([{ type: 'text', text: 'only' }]), 'only');
  const textJoined = request.blocksText(blocks);
  assert.ok(textJoined.includes('hello') && textJoined.includes('world') && !textJoined.includes('think'));
  const thinkJoined = request.blocksText(blocks, 'thinking');
  assert.ok(thinkJoined.includes('think') && !thinkJoined.includes('hello'));
});

test('task1: createAnthropicSink non-stream finish, stopReason mapping and error body shape', () => {
  for (const [stopReason, expected] of [['tool_use', 'tool_use'], ['max_tokens', 'max_tokens'], ['end_turn', 'end_turn'], ['stop', 'end_turn']]) {
    const res = fakeRes();
    const sink = request.createAnthropicSink(res, { request: { stream: false, model: 'm' } });
    assert.equal(sink.protocol, 'anthropic');
    assert.equal(sink.started, false);
    assert.match(sink.id, /^msg_[0-9a-f]{16}$/);
    sink.finish({
      blocks: [{ type: 'text', text: 'hi' }],
      stopReason,
      usage: { inputTokens: 3, outputTokens: 5 },
    });
    assert.equal(res.statusCode, 200);
    const body = JSON.parse(res.text());
    assert.equal(body.id, sink.id);
    assert.equal(body.type, 'message');
    assert.equal(body.role, 'assistant');
    assert.equal(body.model, 'm');
    assert.deepEqual(body.content, [{ type: 'text', text: 'hi' }]);
    assert.equal(body.stop_reason, expected);
    assert.equal(body.stop_sequence, null);
    assert.deepEqual(body.usage, { input_tokens: 3, output_tokens: 5 });
  }

  const errRes = fakeRes();
  const errSink = request.createAnthropicSink(errRes, { request: { stream: false, model: 'm' } });
  errSink.error(400, { message: 'bad', type: 'invalid_request_error', param: 'x', code: 'c1' });
  assert.equal(errRes.statusCode, 400);
  assert.deepEqual(JSON.parse(errRes.text()), {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'bad', param: 'x', code: 'c1' },
  });

  const defRes = fakeRes();
  const defSink = request.createAnthropicSink(defRes, { request: { stream: false, model: 'm' } });
  defSink.error(500, { message: 'boom' });
  assert.equal(defRes.statusCode, 500);
  const defBody = JSON.parse(defRes.text());
  assert.equal(defBody.type, 'error');
  assert.equal(defBody.error.type, 'api_error');
  assert.equal(defBody.error.message, 'boom');
  assert.equal(Object.prototype.hasOwnProperty.call(defBody.error, 'param'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(defBody.error, 'code'), false);
});

test('task1: createAnthropicSink streaming event order, SSE framing and stream errors', () => {
  const res = fakeRes();
  const sink = request.createAnthropicSink(res, { request: { stream: true, model: 'm' } });
  sink.setInputTokens(7);
  sink.start();
  assert.equal(sink.started, true);
  sink.thinking('t');
  sink.text('hi');
  sink.toolUse({ id: 'toolu_1', name: 'f', input: { a: 1 } });
  sink.finish({
    blocks: [{ type: 'tool_use', id: 'toolu_1', name: 'f', input: { a: 1 } }],
    stopReason: 'tool_use',
    usage: { inputTokens: 7, outputTokens: 5 },
  });
  assert.match(String(res.headers['content-type']), /text\/event-stream;\s*charset=utf-8/);
  assert.equal(res.headers['cache-control'], 'no-cache');
  assert.equal(res.writableEnded, true);

  const frames = parseSse(res.text());
  const names = frames.map((f) => f.event);
  for (const f of frames) assert.equal(f.data.type, f.event, `data.type matches event ${f.event}`);
  assert.equal(names[0], 'message_start');
  assert.equal(names[names.length - 2], 'message_delta');
  assert.equal(names[names.length - 1], 'message_stop');
  assert.equal(frames[0].data.message.id, sink.id);

  const starts = frames.filter((f) => f.event === 'content_block_start');
  assert.equal(starts.length, 3);
  assert.deepEqual(starts.map((f) => f.data.content_block.type), ['thinking', 'text', 'tool_use']);
  assert.deepEqual(starts.map((f) => f.data.index), [0, 1, 2]);
  const deltas = frames.filter((f) => f.event === 'content_block_delta').map((f) => f.data.delta.type);
  assert.ok(deltas.includes('thinking_delta') && deltas.includes('text_delta') && deltas.includes('input_json_delta'));
  const md = frames.find((f) => f.event === 'message_delta').data;
  assert.equal(md.delta.stop_reason, 'tool_use');
  assert.equal(md.delta.stop_sequence, null);
  assert.deepEqual(md.usage, { input_tokens: 7, output_tokens: 5 });

  const resE = fakeRes();
  const sinkE = request.createAnthropicSink(resE, { request: { stream: true, model: 'm' } });
  sinkE.setInputTokens(4);
  sinkE.start();
  sinkE.text('partial');
  sinkE.streamError('mid-stream failure');
  const framesE = parseSse(resE.text());
  const lastTwo = framesE.slice(-2).map((f) => f.event);
  assert.deepEqual(lastTwo, ['message_delta', 'message_stop']);
  const mdE = framesE.find((f) => f.event === 'message_delta').data;
  assert.equal(mdE.delta.stop_reason, 'end_turn');
  assert.equal(mdE.usage.output_tokens, 0);
  assert.equal(mdE.usage.input_tokens, 4);
  assert.equal(resE.writableEnded, true);

  const resEv = fakeRes();
  const sinkEv = request.createAnthropicSink(resEv, { request: { stream: true, model: 'm' } });
  sinkEv.start();
  sinkEv.streamErrorEvent({ message: 'bad input', type: 'invalid_request_error', code: 'x' });
  const framesEv = parseSse(resEv.text());
  const errFrame = framesEv[framesEv.length - 1];
  assert.equal(errFrame.event, 'error');
  assert.deepEqual(errFrame.data, {
    type: 'error',
    error: { type: 'invalid_request_error', message: 'bad input', code: 'x' },
  });
  assert.equal(resEv.writableEnded, true);
});

test('task1 global constraint: protocol-layer modules import only node: builtins or relative paths and never direct-api/acp', () => {
  for (const rel of ['doubao-proxy/core/request.mjs', 'doubao-proxy/messages-format.mjs', 'doubao-proxy/validate.mjs']) {
    const abs = path.join(REPO, rel);
    assert.equal(fs.existsSync(abs), true, `missing ${rel}`);
    for (const spec of importSpecifiersOf(fs.readFileSync(abs, 'utf8'))) {
      assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} has non-builtin import ${spec}`);
      if (rel.startsWith('doubao-proxy/core/')) {
        assert.equal(/direct-api|direct-auth|acp-/i.test(spec), false, `${rel} must not import channel module ${spec}`);
      }
    }
  }
  const coreDir = path.join(REPO, 'doubao-proxy', 'core');
  if (fs.existsSync(coreDir)) {
    for (const f of fs.readdirSync(coreDir).filter((x) => x.endsWith('.mjs'))) {
      const rel = `doubao-proxy/core/${f}`;
      for (const spec of importSpecifiersOf(fs.readFileSync(path.join(coreDir, f), 'utf8'))) {
        assert.ok(spec.startsWith('node:') || spec.startsWith('.'), `${rel} has non-builtin import ${spec}`);
        assert.equal(/direct-api|direct-auth|acp-/i.test(spec), false, `${rel} must not import channel module ${spec}`);
      }
    }
  }
});

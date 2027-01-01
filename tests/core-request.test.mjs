import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as mf from '../doubao-proxy/messages-format.mjs';
import * as core from '../doubao-proxy/core/request.mjs';

function fakeRes() {
  const chunks = [];
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false, headers: {},
    socket: { setNoDelay() {} },
    writeHead(status, headers) { res.statusCode = status; res.headersSent = true; res.headers = headers || {}; },
    setHeader(k, v) { res.headers[k] = v; },
    getHeader(k) { return res.headers[k]; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk != null) chunks.push(String(chunk)); res.writableEnded = true; },
    text() { return chunks.join(''); },
  };
  return res;
}

test('core/request: messages-format 旧导出与核心模块是同一函数（re-export 不回归）', () => {
  assert.equal(mf.anthropicToDoubaoPrompt, core.anthropicToDoubaoPrompt);
  assert.equal(mf.buildAcpPrompt, core.buildAcpPrompt);
  assert.equal(mf.doubaoTextToAnthropicBlocks, core.doubaoTextToAnthropicBlocks);
  assert.equal(mf.DOUBAO_INPUT_CHAR_LIMIT, 262144);
});

test('core/request: 规范请求模型字段与 Anthropic 解码', () => {
  const msgs = [{ role: 'user', content: 'hi' }];
  const req = core.createCanonicalRequest({ protocol: core.PROTOCOLS.OPENAI_CHAT, model: 'm1', system: 'SYS', messages: msgs, tools: [], stream: true, maxTokens: 64, effort: 'high', raw: { a: 1 } });
  assert.equal(req.protocol, 'openai-chat');
  assert.equal(req.model, 'm1');
  assert.equal(req.stream, true);
  assert.equal(req.max_tokens, 64);
  assert.equal(req.metadata.effort, 'high');
  assert.equal(req.thinking.type, 'enabled');
  assert.equal(req.__raw.a, 1);
  assert.equal(core.canonicalEffort(req), 'high');
  assert.equal(core.blocksText([{ type: 'thinking', thinking: '想' }, { type: 'text', text: '说' }, { type: 'text', text: '完' }]), '说完');
  const anth = core.decodeAnthropicRequest({ model: 'x', messages: msgs });
  assert.equal(anth.protocol, 'anthropic');
  assert.equal(anth.model, 'x');
});

test('core/request: Anthropic sink 流式事件序列（thinking→text→tool_use→finish）', () => {
  const res = fakeRes();
  const sink = core.createAnthropicSink(res, { request: { model: 'm1', stream: true } });
  assert.equal(sink.protocol, 'anthropic');
  assert.equal(sink.started, false);
  sink.setInputTokens(10);
  sink.start();
  assert.equal(sink.started, true);
  sink.thinking('想');
  sink.text('你');
  sink.text('好');
  sink.toolUse({ id: 't1', name: 'Bash', input: { command: 'ls' } });
  sink.finish({ stopReason: 'tool_use', usage: { inputTokens: 10, outputTokens: 3 } });
  const out = res.text();
  assert.match(out, /event: message_start\ndata: \{.*"input_tokens":10/);
  assert.match(out, /event: content_block_start\ndata: \{.*"type":"thinking"/);
  assert.match(out, /"type":"thinking_delta","thinking":"想"/);
  assert.match(out, /"type":"text_delta","text":"你"/);
  assert.match(out, /"type":"text_delta","text":"好"/);
  assert.match(out, /"type":"tool_use","id":"t1","name":"Bash"/);
  assert.match(out, /"partial_json":"\{\\"command\\":\\"ls\\"\}"/);
  assert.match(out, /"stop_reason":"tool_use"/);
  assert.match(out, /event: message_stop/);
  assert.ok(out.indexOf('message_start') < out.indexOf('content_block_start'));
  assert.equal(res.headersSent, true);
  assert.equal(res.writableEnded, true);
});

test('core/request: Anthropic sink 非流式 JSON、错误体、streamErrorEvent', () => {
  const res = fakeRes();
  const sink = core.createAnthropicSink(res, { request: { model: 'm1', stream: false } });
  sink.finish({ blocks: [{ type: 'text', text: 'hi' }], stopReason: 'end_turn', usage: { inputTokens: 5, outputTokens: 2 } });
  const body = JSON.parse(res.text());
  assert.equal(res.statusCode, 200);
  assert.equal(body.type, 'message');
  assert.equal(body.role, 'assistant');
  assert.match(body.id, /^msg_/);
  assert.equal(body.model, 'm1');
  assert.deepEqual(body.content, [{ type: 'text', text: 'hi' }]);
  assert.equal(body.stop_reason, 'end_turn');
  assert.deepEqual(body.usage, { input_tokens: 5, output_tokens: 2 });

  const res2 = fakeRes();
  const sink2 = core.createAnthropicSink(res2, { request: { model: 'm1', stream: false } });
  sink2.error(502, { message: 'x', type: 'upstream_error' });
  assert.equal(res2.statusCode, 502);
  assert.deepEqual(JSON.parse(res2.text()), { type: 'error', error: { type: 'upstream_error', message: 'x' } });

  const res3 = fakeRes();
  const sink3 = core.createAnthropicSink(res3, { request: { model: 'm1', stream: true } });
  sink3.start();
  sink3.streamErrorEvent({ message: 'too long', type: 'invalid_request_error' });
  assert.match(res3.text(), /event: error\ndata: \{.*"type":"invalid_request_error","message":"too long"/);
  assert.equal(res3.writableEnded, true);
});

test('core/request: 解析 output_config/reasoning_effort/thinking budget 的 effort', () => {
  assert.equal(core.effortFromPayload({ output_config: { effort: 'Low' } }), 'low');
  assert.equal(core.effortFromPayload({ reasoning_effort: 'max' }), 'max');
  assert.equal(core.effortFromPayload({ reasoning: { effort: 'high' } }), 'high');
  assert.equal(core.effortFromPayload({ thinking: { type: 'disabled' } }), 'low');
  assert.equal(core.effortFromPayload({ thinking: { type: 'enabled', budget_tokens: 1024 } }), 'low');
  assert.equal(core.effortFromPayload({ thinking: { type: 'enabled', budget_tokens: 16000 } }), 'high');
  assert.equal(core.effortFromPayload({}), '');
  const anth = core.decodeAnthropicRequest({ model: 'm1', messages: [], output_config: { effort: 'low' } });
  assert.equal(core.canonicalEffort(anth), 'low');
  const low = core.createCanonicalRequest({ protocol: core.PROTOCOLS.OPENAI_CHAT, model: 'm1', effort: 'low' });
  assert.equal(core.canonicalEffort(low), 'low');
  assert.equal(low.thinking.type, 'disabled');
});

test('core/request: Anthropic sink 输出 cache_read_input_tokens（Anthropic 语义 input_tokens 不含缓存）', () => {
  const res = fakeRes();
  const sink = core.createAnthropicSink(res, { request: { model: 'm1', stream: true } });
  sink.setInputTokens(20);
  sink.setCachedTokens(80);
  sink.start();
  sink.finish({ stopReason: 'end_turn', usage: { inputTokens: 20, cachedTokens: 80, outputTokens: 3 } });
  const out = res.text();
  assert.match(out, /event: message_start\ndata: \{.*"cache_read_input_tokens":80/);
  assert.match(out, /event: message_delta\ndata: \{.*"input_tokens":20,"output_tokens":3,"cache_read_input_tokens":80/);
});

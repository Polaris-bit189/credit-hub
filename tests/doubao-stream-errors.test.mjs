import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAnthropicSink } from '../doubao-proxy/core/request.mjs';
import { createOpenAIChatSink } from '../doubao-proxy/core/openai-chat.mjs';
import { createResponsesSink } from '../doubao-proxy/core/responses.mjs';
import { finishAcpStreamError, finishChatStreamError } from '../doubao-proxy/core/stream-errors.mjs';

function fakeRes() {
  const chunks = [];
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false, headers: {},
    socket: { setNoDelay() {} },
    writeHead(status, headers) { res.statusCode = status; res.headersSent = true; res.headers = headers || {}; },
    setHeader(k, v) { res.headers[k] = v; },
    getHeader(k) { return res.headers[k]; },
    write(chunk) { res.headersSent = true; chunks.push(String(chunk)); return true; },
    end(chunk) { if (chunk != null) chunks.push(String(chunk)); res.headersSent = true; res.writableEnded = true; },
    text() { return chunks.join(''); },
  };
  return res;
}

function parseSse(out) {
  return out.split('\n\n').filter(Boolean).map((block) => {
    const lines = block.split('\n');
    const eventLine = lines.find((l) => l.startsWith('event: '));
    const dataLine = lines.find((l) => l.startsWith('data: '));
    return { event: eventLine ? eventLine.slice(7) : null, data: JSON.parse(dataLine.slice(6)) };
  });
}

test('F1: ACP 流式失败 OpenAI Chat 发 error 帧 + [DONE]，不再伪装成正常 stop', () => {
  const res = fakeRes();
  const sink = createOpenAIChatSink(res, { request: { model: 'm1', stream: true }, now: () => 1700000000000 });
  sink.start();
  sink.text('部分');
  finishAcpStreamError(sink, { message: '所有豆包账号都失败: upstream down', usage: { inputTokens: 9, outputTokens: 2 }, res });
  const out = res.text();
  assert.ok(!out.includes('"finish_reason":"stop"'), 'failed stream must not emit a normal stop finish');
  assert.ok(out.endsWith('data: [DONE]\n\n'));
  const frames = out.split('\n\n').filter(Boolean);
  const errFrame = JSON.parse(frames[frames.length - 2].slice('data: '.length));
  assert.ok(errFrame.error, 'error frame present');
  assert.equal(errFrame.error.message, '所有豆包账号都失败: upstream down');
  assert.equal(errFrame.error.code, 'upstream_error');
  assert.equal(errFrame.error.type, 'server_error');
  assert.equal(res.writableEnded, true);
});

test('F1: ACP 流式失败 Responses 发 response.failed 且不触发 onFinish（不写缓存）', () => {
  const res = fakeRes();
  let finishCalls = 0;
  const sink = createResponsesSink(res, {
    request: { model: 'm1', stream: true, __raw: {} },
    now: () => 1700000000000,
    onFinish: () => { finishCalls += 1; },
  });
  sink.start();
  sink.text('部分');
  finishAcpStreamError(sink, { message: 'upstream down', usage: { inputTokens: 4, outputTokens: 1 }, res });
  assert.equal(finishCalls, 0, 'streamError must not call onFinish');
  const evs = parseSse(res.text());
  const last = evs[evs.length - 1];
  assert.equal(last.event, 'response.failed');
  assert.equal(last.data.response.status, 'failed');
  assert.equal(last.data.response.error.code, 'upstream_error');
  assert.equal(last.data.response.error.message, 'upstream down');
  assert.ok(!evs.some((e) => e.event === 'response.completed'));
  assert.equal(res.writableEnded, true);
});

test('F1: ACP 流式失败 Anthropic 维持 M1 空 finish（usage 估算与事件序列不变）', () => {
  const res = fakeRes();
  const sink = createAnthropicSink(res, { request: { model: 'm1', stream: true } });
  sink.start();
  sink.text('部分');
  finishAcpStreamError(sink, { message: 'any error', usage: { inputTokens: 11, outputTokens: 3 }, res });
  const evs = parseSse(res.text());
  assert.equal(evs.some((e) => e.event === 'error'), false);
  assert.equal(evs.some((e) => e.event === 'response.failed'), false);
  const tail = evs.slice(-2).map((e) => e.event);
  assert.deepEqual(tail, ['message_delta', 'message_stop']);
  const md = evs[evs.length - 2].data;
  assert.equal(md.delta.stop_reason, 'end_turn');
  assert.deepEqual(md.usage, { input_tokens: 11, output_tokens: 3 });
  assert.equal(res.writableEnded, true);
});

test('F1: ACP 流式失败但 sink 未开流时 OpenAI 两协议回 502 OpenAI 错误并结束', () => {
  const chatRes = fakeRes();
  const chatSink = createOpenAIChatSink(chatRes, { request: { model: 'm1', stream: true } });
  finishAcpStreamError(chatSink, { message: 'boom', usage: { inputTokens: 1, outputTokens: 0 }, res: chatRes });
  assert.equal(chatRes.statusCode, 502);
  const cj = JSON.parse(chatRes.text());
  assert.equal(cj.error.type, 'server_error');
  assert.equal(cj.error.code, 'upstream_error');
  assert.equal(chatRes.writableEnded, true);

  const respRes = fakeRes();
  let finishCalls = 0;
  const respSink = createResponsesSink(respRes, {
    request: { model: 'm1', stream: true, __raw: {} },
    onFinish: () => { finishCalls += 1; },
  });
  finishAcpStreamError(respSink, { message: 'boom', usage: { inputTokens: 1, outputTokens: 0 }, res: respRes });
  assert.equal(respRes.statusCode, 502);
  assert.equal(finishCalls, 0);
  const rj = JSON.parse(respRes.text());
  assert.equal(rj.error.type, 'server_error');
  assert.equal(rj.error.code, 'upstream_error');
  assert.equal(respRes.writableEnded, true);
});

test('F2: sink 未 started（delta 全被过滤器缓存）时上游失败回 502 并结束响应，不挂死', () => {
  for (const [kind, makeSink] of [
    ['openai-chat', (res, onFinish) => createOpenAIChatSink(res, { request: { model: 'm1', stream: true } })],
    ['openai-responses', (res, onFinish) => createResponsesSink(res, { request: { model: 'm1', stream: true, __raw: {} }, onFinish })],
    ['anthropic', (res) => createAnthropicSink(res, { request: { model: 'm1', stream: true } })],
  ]) {
    const res = fakeRes();
    let finishCalls = 0;
    const sink = makeSink(res, () => { finishCalls += 1; });
    assert.equal(sink.started, false, `${kind} starts unstarted`);
    // 模拟收到真实 delta 但被 <dsh_tool_call> 部分前缀过滤器缓存：sink.start() 从未调用
    finishChatStreamError(sink, 'upstream mid-stream failure', { res });
    assert.equal(res.statusCode, 502, `${kind} 502`);
    assert.equal(res.headersSent, true, `${kind} headers sent`);
    assert.equal(res.writableEnded, true, `${kind} response ended (no hang)`);
    assert.equal(finishCalls, 0, `${kind} onFinish not called`);
    if (kind === 'anthropic') {
      const j = JSON.parse(res.text());
      assert.equal(j.type, 'error');
      assert.equal(j.error.type, 'upstream_error');
    } else {
      const j = JSON.parse(res.text());
      assert.equal(j.type, undefined);
      assert.equal(j.error.type, 'server_error');
      assert.equal(j.error.code, 'upstream_error');
      assert.equal(j.error.message, 'upstream mid-stream failure');
    }
  }
});

test('F2: sink 已 started 时仍走 streamError 协议错误帧；headersSent 且未 started 只 end 不重写', () => {
  const chatRes = fakeRes();
  const chatSink = createOpenAIChatSink(chatRes, { request: { model: 'm1', stream: true } });
  chatSink.start();
  chatSink.text('部分');
  finishChatStreamError(chatSink, 'late failure', { res: chatRes });
  const out = chatRes.text();
  assert.ok(out.endsWith('data: [DONE]\n\n'));
  assert.ok(!out.includes('"finish_reason":"stop"'));
  assert.equal(chatRes.writableEnded, true);

  const respRes = fakeRes();
  let finishCalls = 0;
  const respSink = createResponsesSink(respRes, {
    request: { model: 'm1', stream: true, __raw: {} },
    onFinish: () => { finishCalls += 1; },
  });
  respSink.start();
  respSink.text('部分');
  finishChatStreamError(respSink, 'late failure', { res: respRes });
  const evs = parseSse(respRes.text());
  assert.equal(evs[evs.length - 1].event, 'response.failed');
  assert.equal(finishCalls, 0);
  assert.equal(respRes.writableEnded, true);

  const headerRes = fakeRes();
  headerRes.headersSent = true;
  let errorCalls = 0;
  const fakeSink = { started: false, error() { errorCalls += 1; }, streamError() { throw new Error('should not streamError'); } };
  finishChatStreamError(fakeSink, 'msg', { res: headerRes });
  assert.equal(errorCalls, 0);
  assert.equal(headerRes.writableEnded, true);
});

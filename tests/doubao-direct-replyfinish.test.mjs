import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDirectClient } from '../doubao-proxy/direct-api.js';

// 假上游：发一个 SSE 流，end_type=3 之后继续挂着不关（模拟 Work 模型 60s 尾巴），
// 看 chatStream 是否在 end_type=3 就收尾（followAsync 默认 false），以及 followAsync=true 时是否等 EOF。
function sseResponse(events) {
  const enc = new TextEncoder();
  let i = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (i >= events.length) { await new Promise((r) => setTimeout(r, 2000)); controller.close(); return; }
      controller.enqueue(enc.encode(events[i++]));
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const ACK = 'id: 1\nevent: SSE_ACK\ndata: {"ack_client_meta":{"conversation_id":"c1","section_id":"s1"},"query_list":[{"message_index":1}]}\n\n';
const TEXT = 'id: 2\nevent: STREAM_CHUNK\ndata: {"content_block":[{"block_type":10000,"content":{"text_block":{"text":"hi"}}}]}\n\n';
const END2 = 'id: 3\nevent: SSE_REPLY_END\ndata: {"end_type":2,"answer_finish_attr":{"has_suggest":false}}\n\n';
const END3 = 'id: 3\nevent: SSE_REPLY_END\ndata: {"end_type":3}\n\n';

function makeClient(events) {
  const auth = { resolveCookie: async () => 'cookie=1', deviceParams: () => ({ deviceId: '1' }) };
  return createDirectClient({ auth, fetchImpl: async () => sseResponse(events), getConfig: () => ({}) });
}

test('chatStream: 见到 SSE_REPLY_END end_type=2(AnswerFinish) 也立刻收尾（Work 模式不发 end_type=3）', async () => {
  const client = makeClient([ACK, TEXT, END2]);
  const t0 = Date.now();
  let text = '';
  const out = await client.chatStream({ text: 'x', model: { id: 'person-deepseek-v4-1-flash-261017', agentMode: 1 }, onText: (d) => { text += d; } });
  assert.equal(text, 'hi');
  assert.ok(Date.now() - t0 < 1500, `should finish quickly, took ${Date.now() - t0}ms`);
  assert.equal(out.conversationId, 'c1');
});

test('chatStream: 见到 SSE_REPLY_END end_type=3 就收尾（不陪等上游 60s）', async () => {
  const client = makeClient([ACK, TEXT, END3]);
  const t0 = Date.now();
  let text = '';
  const out = await client.chatStream({ text: 'x', model: { id: '9' }, onText: (d) => { text += d; } });
  assert.equal(text, 'hi');
  assert.ok(Date.now() - t0 < 1500, `should finish quickly, took ${Date.now() - t0}ms`);
  assert.equal(out.conversationId, 'c1');
  assert.equal(out.sectionId, 's1');
  assert.equal(out.messageIndex, 1);
});

test('chatStream: followAsync=true 时等连接自然 EOF', async () => {
  const client = makeClient([ACK, TEXT, END3]);
  const t0 = Date.now();
  await client.chatStream({ text: 'x', model: { id: '9' }, followAsync: true });
  assert.ok(Date.now() - t0 >= 1500, 'followAsync should wait for EOF');
});

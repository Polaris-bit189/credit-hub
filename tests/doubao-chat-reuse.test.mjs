import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chatToolsFingerprint, chatSnapshot, chatReuseRejectReason, chatDeltaFor,
  newChatConversation, nextChatConversation,
} from '../doubao-proxy/chat-reuse.mjs';
import { renderChatDelta } from '../doubao-proxy/messages-format.mjs';
import { sysFingerprint } from '../doubao-proxy/acp-runner.js';

const tools = [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];
const sys = 'You are a coding assistant.';

const m1 = [{ role: 'user', content: 'hi' }];
const m2 = [
  { role: 'user', content: 'hi' },
  { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
  { role: 'user', content: '[测试] 继续' },
];
const baseReq = { accountKey: 'slot-1', tools, system: sys, messages: m2, modelId: '3', effort: 'medium' };

function makeState(overrides = {}) {
  const st = newChatConversation({ id: 'c1', accountKey: 'slot-1', tools, system: sys, modelId: '3', effort: 'medium', localConversationId: 'cli-x', messages: m1, now: 1000 });
  const next = nextChatConversation(st, { info: { conversationId: '999', sectionId: '888', messageIndex: 5 }, messages: m1, now: 2000 });
  return { ...next, ...overrides };
}

test('renderChatDelta：跳过 assistant，只渲染新增的 user/tool_result/system 文本', () => {
  assert.equal(renderChatDelta(m1, 1), '');
  assert.equal(renderChatDelta(m2, 1), '[用户]\n[测试] 继续');
  assert.equal(
    renderChatDelta([{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hello' }] }], 0),
    '[工具结果]\nhello',
  );
  assert.equal(
    renderChatDelta([{ role: 'system', content: '<total_tokens>10 tokens left</total_tokens>' }], 0),
    '[用户]\n<total_tokens>10 tokens left</total_tokens>',
  );
});

test('chatDeltaFor：同账号/工具/系统/模型/effort 且消息前缀延伸 → 返回增量', () => {
  const snap = chatSnapshot(makeState());
  assert.equal(chatReuseRejectReason(snap, baseReq), '');
  assert.equal(chatDeltaFor(snap, baseReq), '[用户]\n[测试] 继续');
});

test('chatReuseRejectReason：各拒绝分支', () => {
  const snap = chatSnapshot(makeState());
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, accountKey: 'slot-2' }), 'account');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, tools: [{ ...tools[0], description: 'changed' }] }), 'tools');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, system: 'different system' }), 'sys');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, modelId: '0' }), 'model');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, effort: 'high' }), 'effort');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, messages: m1 }), 'no-new-messages');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, messages: [...m1, { role: 'assistant', content: 'x' }] }), 'tail-not-user');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, messages: [...m1, { role: 'system', content: 'reminder' }] }), 'tail-system-only');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, messages: [{ role: 'user', content: 'edited' }, ...m2.slice(1)] }), 'prefix-mismatch@0');
  assert.equal(chatReuseRejectReason(snap, { ...baseReq, messages: [...m1, { role: 'user', content: [] }] }), 'empty-delta');
  assert.equal(chatReuseRejectReason(null, baseReq), 'no-snapshot');
  assert.equal(chatReuseRejectReason(chatSnapshot({ ...makeState(), reusable: false }), baseReq), 'not-reusable');
});

test('尾部 system 提醒（<total_tokens>）仍随增量发出；工具指纹随工具清单变化', () => {
  const snap = chatSnapshot(makeState());
  const req2 = { ...baseReq, messages: [...m1, ...m2.slice(1), { role: 'system', content: '<total_tokens>5 tokens left</total_tokens>' }] };
  assert.equal(chatDeltaFor(snap, req2), '[用户]\n[测试] 继续\n\n[用户]\n<total_tokens>5 tokens left</total_tokens>');
  assert.notEqual(chatToolsFingerprint(tools), chatToolsFingerprint([...tools, { name: 'Read', description: 'read', input_schema: { type: 'object' } }]));
  assert.equal(chatToolsFingerprint([]), '');
  // system 的易变片段（日期 / git 状态快照）不影响指纹
  const sysA = ["SYS", "Today's date: 2026-12-30", "gitStatus: This is the git status at the start of the conversation.", "M a.js"].join(String.fromCharCode(10));
  const sysB = ["SYS", "Today's date: 2026-12-31", "gitStatus: This is the git status at the start of the conversation.", "?? b.js"].join(String.fromCharCode(10));
  const snapA = chatSnapshot(makeState({ sysHash: sysFingerprint(sysA) }));
  assert.equal(chatReuseRejectReason(snapA, { ...baseReq, system: sysA }), '');
  assert.equal(chatReuseRejectReason(snapA, { ...baseReq, system: sysB }), '');
  assert.equal(chatReuseRejectReason(snapA, { ...baseReq, system: 'totally different' }), 'sys');
});

test('nextChatConversation：刷新 seen 与会话元数据（messageIndex 取最大）', () => {
  const st = newChatConversation({ id: 'c1', accountKey: 'slot-1', tools, system: sys, modelId: '3', effort: 'medium', localConversationId: 'cli-x', messages: m1, now: 1000 });
  assert.equal(st.conversationId, '');
  const a = nextChatConversation(st, { info: { conversationId: '999', sectionId: '888', messageIndex: 5 }, messages: m2, now: 2000 });
  assert.equal(a.conversationId, '999');
  assert.equal(a.sectionId, '888');
  assert.equal(a.messageIndex, 5);
  assert.equal(a.lastUsedAt, 2000);
  assert.equal(a.seen.length, 3);
  const b = nextChatConversation(a, { info: { conversationId: '999', sectionId: '888', messageIndex: 3 }, messages: m2, now: 3000 });
  assert.equal(b.messageIndex, 5);
});

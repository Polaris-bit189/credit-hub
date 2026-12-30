import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashMessages,
  toolsFingerprint,
  sysFingerprint,
  renderDeltaPrompt,
  idleDeltaFor,
} from '../doubao-proxy/acp-runner.js';

const tools = [
  { name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
  { name: 'Read', description: 'read', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } },
];

const baseMessages = [
  { role: 'user', content: '第一问' },
  { role: 'assistant', content: [{ type: 'text', text: '第一答' }] },
  { role: 'user', content: '第二问' },
];

function snapshotOf(messages, extra = {}) {
  return {
    closed: false,
    dead: false,
    reusable: true,
    pendingCount: 0,
    turnOpen: false,
    accountKey: 'default',
    toolsFp: toolsFingerprint(tools),
    model: 'person-deepseek-v4-1-flash-261017',
    effort: 'low',
    sysHash: sysFingerprint('SYS'),
    seen: hashMessages(messages),
    ...extra,
  };
}

const baseTask = {
  accountKey: 'default',
  tools,
  system: 'SYS',
  model: 'person-deepseek-v4-1-flash-261017',
  effort: 'low',
  messages: baseMessages,
};

test('hashMessages: cache_control 等易变字段不影响消息指纹；文本变化会改变指纹', () => {
  const a = hashMessages([{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]);
  const b = hashMessages([{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }]);
  assert.deepEqual(a, b);

  const c = hashMessages([{ role: 'user', content: [{ type: 'text', text: 'hi!' }] }]);
  assert.notDeepEqual(a, c);
});

test('toolsFingerprint / sysFingerprint: 工具 schema 或系统提示词变化会改变指纹', () => {
  assert.equal(toolsFingerprint(tools), toolsFingerprint(JSON.parse(JSON.stringify(tools))));
  const changed = JSON.parse(JSON.stringify(tools));
  changed[0].description = 'changed';
  assert.notEqual(toolsFingerprint(tools), toolsFingerprint(changed));

  assert.equal(sysFingerprint('SYS'), sysFingerprint([{ type: 'text', text: 'SYS' }]));
  assert.notEqual(sysFingerprint('SYS'), sysFingerprint('SYS2'));
});

test('renderDeltaPrompt: 跳过助手回声，只渲染新的用户/工具结果文本', () => {
  const snap = snapshotOf(baseMessages);
  const next = [
    ...baseMessages,
    { role: 'assistant', content: [{ type: 'text', text: 'CLI 自己的回答' }] },
    { role: 'user', content: [{ type: 'text', text: '第三问' }, { type: 'tool_result', tool_use_id: 't1', content: 'RESULT' }] },
  ];
  const delta = renderDeltaPrompt(next, snap.seen.length);
  assert.match(delta, /\[用户\]\n第三问/);
  assert.match(delta, /\[工具结果\]\nRESULT/);
  assert.ok(!delta.includes('CLI 自己的回答'));
});

test('idleDeltaFor: 前缀延伸的同对话新请求命中，返回增量', () => {
  const snap = snapshotOf(baseMessages);
  const task = {
    ...baseTask,
    messages: [
      ...baseMessages,
      { role: 'assistant', content: [{ type: 'text', text: '第一轮最终回答' }] },
      { role: 'user', content: '第三问' },
    ],
  };
  const delta = idleDeltaFor(snap, task);
  assert.ok(delta !== null);
  assert.match(delta, /\[用户\]\n第三问/);
  assert.ok(!delta.includes('第一轮最终回答'));
});

test('idleDeltaFor: 账号 / 工具 / 系统提示词 / 模型 / effort 任一变化都不复用', () => {
  const snap = snapshotOf(baseMessages);
  const next = [...baseMessages, { role: 'assistant', content: '答' }, { role: 'user', content: '新问题' }];
  assert.ok(idleDeltaFor(snap, { ...baseTask, messages: next }) !== null);

  assert.equal(idleDeltaFor(snap, { ...baseTask, accountKey: 'slot-2', messages: next }), null);
  assert.equal(idleDeltaFor(snap, { ...baseTask, tools: tools.slice(0, 1), messages: next }), null);
  assert.equal(idleDeltaFor(snap, { ...baseTask, system: 'SYS-NEW', messages: next }), null);
  assert.equal(idleDeltaFor(snap, { ...baseTask, model: 'other-model', messages: next }), null);
  assert.equal(idleDeltaFor(snap, { ...baseTask, effort: 'medium', messages: next }), null);
});

test('idleDeltaFor: 前缀被改写（压缩/换对话）、无新增、结尾非 user、会话不可用都不复用', () => {
  const snap = snapshotOf(baseMessages);
  const next = [...baseMessages, { role: 'assistant', content: '答' }, { role: 'user', content: '新问题' }];

  // 压缩后第一条消息被改写
  const rewritten = [{ role: 'user', content: '压缩摘要' }, ...next.slice(1)];
  assert.equal(idleDeltaFor(snap, { ...baseTask, messages: rewritten }), null);

  // 同一请求重发（无增量）
  assert.equal(idleDeltaFor(snap, { ...baseTask, messages: baseMessages }), null);

  // 结尾不是 user
  const tailAssistant = [...baseMessages, { role: 'assistant', content: '只有助手' }];
  assert.equal(idleDeltaFor(snap, { ...baseTask, messages: tailAssistant }), null);

  // 会话不可用
  assert.equal(idleDeltaFor({ ...snap, reusable: false }, { ...baseTask, messages: next }), null);
  assert.equal(idleDeltaFor({ ...snap, pendingCount: 1 }, { ...baseTask, messages: next }), null);
  assert.equal(idleDeltaFor({ ...snap, turnOpen: true }, { ...baseTask, messages: next }), null);
  assert.equal(idleDeltaFor({ ...snap, closed: true }, { ...baseTask, messages: next }), null);
});

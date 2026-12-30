import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  anthropicToDoubaoPrompt, renderChatDelta, HARNESS_FRAMING,
} from '../doubao-proxy/messages-format.mjs';

const bigTools = [
  { name: 'Bash', description: 'x'.repeat(3000), input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
];

test('anthropicToDoubaoPrompt: 预算把 framing/system/工具段算进去（工具清单不把历史挤爆之外也不得超限）', () => {
  const payload = {
    system: 'SYS'.repeat(500),
    tools: bigTools,
    messages: [
      { role: 'user', content: 'OLD-' + 'a'.repeat(5000) },
      { role: 'assistant', content: 'MID-' + 'b'.repeat(5000) },
      { role: 'user', content: 'NEW-END' },
    ],
  };
  const maxChars = 12000; // 工具段 ~3.3k + system 1.5k + framing 0.5k → 历史只剩 ~6.7k，OLD/MID 至少丢一条
  const p = anthropicToDoubaoPrompt(payload, { maxChars });
  assert.ok(p.length <= maxChars, `prompt ${p.length} > ${maxChars}`);
  assert.ok(p.includes('NEW-END'));
  assert.ok(p.includes('<dsh_tool_call>'));
  assert.ok(p.startsWith(HARNESS_FRAMING));
  // 固定开销都占满时，历史里较早的大段应被裁掉
  assert.ok(!p.includes('OLD-'));
});

test('anthropicToDoubaoPrompt: 预算充足时不裁历史', () => {
  const payload = { system: 'S', tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: {} } }], messages: [{ role: 'user', content: 'hello' }] };
  const p = anthropicToDoubaoPrompt(payload, { maxChars: 262144 });
  assert.ok(p.includes('hello'));
  assert.ok(p.includes('[可用工具（JSON Schema）]'));
});

test('renderChatDelta: 与 anthropicToDoubaoPrompt 对同一条消息的渲染一致', () => {
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: 'A' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'B' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'out' }, { type: 'text', text: 'C' }] },
  ];
  const delta = renderChatDelta(msgs, 2);
  assert.equal(delta, '[工具结果]\nout\n\n[用户]\nC');
  const full = anthropicToDoubaoPrompt({ messages: msgs });
  assert.ok(full.includes(delta));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  HARNESS_FRAMING,
  TOOL_FORCE_FIRST_TURN,
  TOOL_CONTINUE_TEXT,
  anthropicToAcpPrompt,
  buildAcpPrompt,
  anthropicToDoubaoPrompt,
  doubaoTextToAnthropicBlocks,
} from '../doubao-proxy/messages-format.mjs';

const tools = [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }];

test('anthropicToDoubaoPrompt: 含系统段与 dsh_tool_call 协议；无历史 tool_use 时附带首轮强制段', () => {
  const p = anthropicToDoubaoPrompt({ system: 'SYS', messages: [{ role: 'user', content: 'hi' }], tools });
  assert.ok(p.startsWith(HARNESS_FRAMING));
  assert.match(p, /\[系统\]\nSYS/);
  assert.match(p, /<dsh_tool_call>/);
  assert.ok(p.includes(TOOL_FORCE_FIRST_TURN));

  const withHistory = anthropicToDoubaoPrompt({
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
    ],
    tools,
  });
  assert.ok(withHistory.includes('<dsh_tool_call>'));
  // 静态工具要求不随轮次变化，历史里有 tool_use 时仍保留（保证 append-only 前缀稳定）
  assert.ok(withHistory.includes(TOOL_FORCE_FIRST_TURN));
  assert.ok(withHistory.includes(TOOL_CONTINUE_TEXT));
  assert.ok(withHistory.indexOf('[可用工具（JSON Schema）]') < withHistory.indexOf('[助手]'));
});

test('anthropicToAcpPrompt: tool_use / tool_result 转成文字协议，不带 dsh_tool_call 标签', () => {
  const p = anthropicToAcpPrompt({
    system: 'S',
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'file-a' }] },
    ],
  });
  assert.match(p, /\[系统\]\nS/);
  assert.match(p, /\[助手\] 调用工具 Bash \{"command":"ls"\}/);
  assert.match(p, /\[工具结果\]\nfile-a/);
  assert.ok(!p.includes('<dsh_tool_call>'));
});

test('doubaoTextToAnthropicBlocks: 标签 → tool_use；尾逗号坏 JSON 也能解析；普通文本 → text', () => {
  const blocks = doubaoTextToAnthropicBlocks('看下目录 <dsh_tool_call>{"name":"Bash","arguments":{"command":"ls"}}</dsh_tool_call>');
  const tu = blocks.find((b) => b.type === 'tool_use');
  assert.ok(tu);
  assert.equal(tu.name, 'Bash');
  assert.deepEqual(tu.input, { command: 'ls' });
  assert.ok(blocks.some((b) => b.type === 'text' && b.text.includes('看下目录')));

  const bad = doubaoTextToAnthropicBlocks('<dsh_tool_call>{"name":"Bash","arguments":{"command":"ls"},}</dsh_tool_call>');
  const tu2 = bad.find((b) => b.type === 'tool_use');
  assert.ok(tu2);
  assert.deepEqual(tu2.input, { command: 'ls' });

  const plain = doubaoTextToAnthropicBlocks('普通回复');
  assert.deepEqual(plain, [{ type: 'text', text: '普通回复' }]);
});

test('buildAcpPrompt: 未超预算不裁剪，结果与 anthropicToAcpPrompt 一致', () => {
  const payload = {
    system: 'S',
    messages: [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'ok' },
    ],
  };
  const a = buildAcpPrompt(payload, { maxChars: 10000 });
  const b = buildAcpPrompt(payload);
  assert.equal(a.truncated, false);
  assert.equal(a.droppedChars, 0);
  assert.equal(a.prompt, b.prompt);
  assert.equal(a.prompt, anthropicToAcpPrompt(payload));
});

test('buildAcpPrompt: 超预算时从最旧的消息丢起，保留 system 与最近消息', () => {
  const payload = {
    system: 'SYS',
    messages: [
      { role: 'user', content: 'OLD-' + 'a'.repeat(500) },
      { role: 'assistant', content: 'MID-' + 'b'.repeat(500) },
      { role: 'user', content: 'NEW-END' },
    ],
  };
  const out = buildAcpPrompt(payload, { maxChars: 400 });
  assert.equal(out.truncated, true);
  assert.ok(out.droppedChars > 0);
  assert.match(out.prompt, /^\[系统\]\nSYS/);
  assert.match(out.prompt, /\[历史裁剪\]/);
  assert.match(out.prompt, /NEW-END/);
  assert.ok(!out.prompt.includes('OLD-'));
  assert.ok(out.prompt.length <= 400 + 120, '预算 + 裁剪提示本身，不应包含被丢的大段历史');
});

test('buildAcpPrompt: 被丢消息的 tool_use 对应的 tool_result 一并丢弃（不留孤儿结果）', () => {
  const payload = {
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_old', name: 'Bash', input: { command: 'x'.repeat(200) } }, { type: 'text', text: 'y'.repeat(200) }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_old', content: 'OLD_RESULT' }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_new', name: 'Read', input: { file: 'a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_new', content: 'NEW_RESULT' }] },
    ],
  };
  const out = buildAcpPrompt(payload, { maxChars: 200 });
  assert.equal(out.truncated, true);
  assert.ok(!out.prompt.includes('OLD_RESULT'));
  assert.match(out.prompt, /NEW_RESULT/);
  assert.match(out.prompt, /调用工具 Read/);
});

test('buildAcpPrompt: 最后一条自己就超预算时从尾部硬裁，保住开头', () => {
  const payload = {
    messages: [
      { role: 'user', content: 'QUESTION-HEAD ' + 'z'.repeat(2000) + ' TAIL-MARK' },
    ],
  };
  const out = buildAcpPrompt(payload, { maxChars: 300 });
  assert.equal(out.truncated, true);
  assert.match(out.prompt, /QUESTION-HEAD/);
  assert.ok(!out.prompt.includes('TAIL-MARK'));
  assert.ok(out.prompt.length < 700);
});
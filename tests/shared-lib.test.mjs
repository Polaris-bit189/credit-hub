import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, estimateRequestTokens, requestText } from '../lib/tokens.mjs';
import { isTooLong, parseContextLimit, TOO_LONG_RE } from '../lib/upstream-errors.mjs';
import { classifyUpstreamError, TOO_LONG_RE as RE2 } from '../lib/failover.mjs';
import { createContextLimits } from '../lib/context-limits.mjs';

test('tokens: estimateTokens CJK ≈0.7、ASCII ≈1/4；空文本 0', () => {
  assert.equal(estimateTokens(''), 0);
  assert.equal(estimateTokens('abcdefgh'), 2);
  assert.equal(estimateTokens('一二三四五六七八九十'), 7);
  assert.ok(estimateTokens('你好 world') > 1);
});

test('tokens: estimateRequestTokens 计入 system / tool_use / tool_result / tools', () => {
  const base = { messages: [{ role: 'user', content: 'hi' }] };
  const big = {
    system: 'x'.repeat(400),
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'echo hi' } }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'y'.repeat(400) }] },
    ],
    tools: [{ name: 'Bash', description: 'z'.repeat(400), input_schema: { type: 'object' } }],
  };
  assert.ok(estimateRequestTokens(big) > estimateRequestTokens(base) + 200);
  assert.ok(estimateRequestTokens({}) >= 1);
  assert.equal(estimateRequestTokens({ messages: { bad: true } }), 1, 'messages 不是数组也不能抛');
  assert.match(requestText(big), /tool_use|Bash/);
});

test('upstream-errors: TOO_LONG_RE / isTooLong 覆盖各家文案', () => {
  for (const s of [
    'prompt is too long: 100001 tokens > 100000 maximum',
    'context_length_exceeded: too many tokens',
    "This model's maximum context length is 128000 tokens",
    '输入内容超过最大长度',
    'ACP -32603: The message stream returned an error. (error code 613020001)',
  ]) assert.equal(isTooLong(s), true, s);
  assert.equal(isTooLong('rate limited'), false);
  assert.equal(TOO_LONG_RE, RE2);
});

test('upstream-errors: parseContextLimit 解析上限数字，解析不到返回 null', () => {
  assert.equal(parseContextLimit('prompt is too long: 100001 tokens > 100000 maximum'), 100000);
  assert.equal(parseContextLimit('prompt is too long: 1083738 tokens > 1048576 maximum'), 1048576);
  assert.equal(parseContextLimit('maximum context length is 128000 tokens'), 128000);
  assert.equal(parseContextLimit('error code 613020001'), null);
  assert.equal(parseContextLimit(''), null);
});

test('classifyUpstreamError: too_long 带 limit，其余分支不变', () => {
  const t = classifyUpstreamError(400, 'prompt is too long: 100001 tokens > 100000 maximum');
  assert.equal(t.action, 'too_long');
  assert.equal(t.limit, 100000);
  assert.equal(classifyUpstreamError(400, 'prompt is too long: no digits').limit, null);
  assert.equal(classifyUpstreamError(429, 'x', '120').cooldownSeconds, 120);
  assert.equal(classifyUpstreamError(500, 'boom').cooldownSeconds, 15);
});

test('context-limits: 只收紧不放松，过期后重新学习', () => {
  let t = 1000;
  const cl = createContextLimits({ ttlMs: 60000, now: () => t });
  // 先学到 100000
  cl.observe('doubao', null, 100000);
  assert.equal(cl.limitOf('doubao'), 100000);
  // 后来的失败请求估算更大（不带数字时只会高估）：不能覆盖掉已经学到的小值
  cl.observe('doubao', null, 510148);
  assert.equal(cl.limitOf('doubao'), 100000);
  // 更小的估算可以收紧
  cl.observe('doubao', null, 80000);
  assert.equal(cl.limitOf('doubao'), 80000);
  // 上游给了明确数字且更小 → 用数字；数字更大 → 仍取小值
  cl.observe('doubao', 60000, 999999);
  assert.equal(cl.limitOf('doubao'), 60000);
  cl.observe('doubao', 200000, 999999);
  assert.equal(cl.limitOf('doubao'), 60000);
  // 无效值忽略
  cl.observe('doubao', null, 0);
  cl.observe('other', null, null);
  assert.equal(cl.limitOf('doubao'), 60000);
  assert.equal(cl.limitOf('other'), null);
  // TTL 过期后重新学习（可以变大）
  t += 60001;
  assert.equal(cl.limitOf('doubao'), null);
  cl.observe('doubao', null, 150000);
  assert.equal(cl.limitOf('doubao'), 150000);
});

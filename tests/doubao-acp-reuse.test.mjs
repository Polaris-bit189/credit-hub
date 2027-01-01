import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  hashMessages,
  toolsFingerprint,
  sysFingerprint,
  renderDeltaPrompt,
  idleDeltaFor,
  idleDeltaRejectReason,
  toBridgeTools,
  buildToolGuide,
  clipDescription,
  CORE_MCP_TOOLS,
  MAX_TOOL_DESCRIPTION_CHARS,
  TOOL_PREFIX,
  resolveAcpWorkspace,
  isTransientPermissionUnavailable,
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

test('sysFingerprint: 剥掉 <env>/日期/cwd 等易变内容后，同一对话跨轮指纹不变', () => {
  const turn1 = 'You are Claude Code.\n<env>\nWorking directory: D:\\project\\edu\nIs directory a git repo: false\nToday\'s date: 2026-12-29\n</env>\n请遵循规范。';
  const turn2 = 'You are Claude Code.\n<env>\nWorking directory: D:\\project\\edu\nIs directory a git repo: false\nToday\'s date: 2026-12-30\n</env>\n请遵循规范。';
  assert.equal(sysFingerprint(turn1), sysFingerprint(turn2));
  assert.equal(sysFingerprint(turn1), sysFingerprint([{ type: 'text', text: turn2 }]));

  // 稳定指令文本变了仍必须换指纹
  assert.notEqual(sysFingerprint(turn1), sysFingerprint(turn1.replace('请遵循规范。', '请遵循新规范。')));
});

test('idleDeltaFor: system 只有日期等动态内容变化时，同对话新请求仍可复用空闲会话', () => {
  const snap = snapshotOf(baseMessages, { sysHash: sysFingerprint('SYS\n<env>\nToday\'s date: 2026-12-29\n</env>') });
  const task = {
    ...baseTask,
    system: 'SYS\n<env>\nToday\'s date: 2026-12-30\n</env>',
    messages: [...baseMessages, { role: 'assistant', content: '答' }, { role: 'user', content: '新问题' }],
  };
  const delta = idleDeltaFor(snap, task);
  assert.ok(delta !== null);
  assert.match(delta, /\[用户\]\n新问题/);
});

test('sysFingerprint: 纯文本 gitStatus 快照与 <total_tokens> 计数变化不算改动', () => {
  const base = 'You are Claude Code.\n<total_tokens>15000000 tokens left</total_tokens>';
  const withGit = (status) => `${base}\n\ngitStatus: This is the git status at the start of the conversation. Note that this status is a snapshot in time, and will not update during the conversation.\n\nCurrent branch: main\n\nStatus:\n${status}\n\nRecent commits:\n${status ? 'abc123 fix' : 'def456 feat'}`;
  assert.equal(sysFingerprint(withGit(' M a.js')), sysFingerprint(withGit(' M a.js\n?? b.js')));
  assert.equal(sysFingerprint(base), sysFingerprint(withGit(' M a.js')));
  assert.equal(sysFingerprint(base.replace('15000000', '14990000')), sysFingerprint(base));
  // 稳定指令变了仍然换指纹
  assert.notEqual(sysFingerprint(base), sysFingerprint(base + '\n新增指令'));
});

test('idleDeltaFor: 末尾带 role=system 的计数提醒仍可复用；只有提醒没有新 user 消息不复用', () => {
  const snap = snapshotOf(baseMessages);
  const withUser = [
    ...baseMessages,
    { role: 'assistant', content: [{ type: 'text', text: '答' }] },
    { role: 'user', content: '第三问' },
    { role: 'system', content: '<total_tokens>15000000 tokens left</total_tokens>' },
  ];
  const delta = idleDeltaFor(snap, { ...baseTask, messages: withUser });
  assert.ok(delta !== null);
  assert.match(delta, /\[用户\]\n第三问/);
  assert.match(delta, /\[系统\]\n<total_tokens>/);

  const reminderOnly = [...baseMessages, { role: 'system', content: '提醒' }];
  assert.equal(idleDeltaFor(snap, { ...baseTask, messages: reminderOnly }), null);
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

test('idleDeltaFor: 账号 / 工具 / 系统提示词任一变化都不复用；模型 / effort 不同可复用（复用前会切换）', () => {
  const snap = snapshotOf(baseMessages);
  const next = [...baseMessages, { role: 'assistant', content: '答' }, { role: 'user', content: '新问题' }];
  assert.ok(idleDeltaFor(snap, { ...baseTask, messages: next }) !== null);

  assert.equal(idleDeltaFor(snap, { ...baseTask, accountKey: 'slot-2', messages: next }), null);
  assert.equal(idleDeltaFor(snap, { ...baseTask, tools: tools.slice(0, 1), messages: next }), null);
  assert.equal(idleDeltaFor(snap, { ...baseTask, system: 'SYS-NEW', messages: next }), null);
  // model / effort 不再拒绝复用：runDeltaOnIdleSession 会在同会话上 set_model / set_config_option 后发增量
  assert.ok(idleDeltaFor(snap, { ...baseTask, model: 'other-model', messages: next }) !== null);
  assert.ok(idleDeltaFor(snap, { ...baseTask, effort: 'medium', messages: next }) !== null);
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

test('idleDeltaRejectReason: 能指出卡在哪个条件（供诊断日志用）', () => {
  const snap = snapshotOf(baseMessages);
  const next = [...baseMessages, { role: 'assistant', content: '答' }, { role: 'user', content: '新问题' }];
  assert.equal(idleDeltaRejectReason(snap, { ...baseTask, messages: next }), '');
  assert.equal(idleDeltaRejectReason(snap, { ...baseTask, accountKey: 'slot-2', messages: next }), 'account');
  assert.equal(idleDeltaRejectReason(snap, { ...baseTask, system: 'SYS-NEW', messages: next }), 'sys');
  assert.equal(idleDeltaRejectReason({ ...snap, pendingCount: 1 }, { ...baseTask, messages: next }), 'pending');
  assert.equal(idleDeltaRejectReason({ ...snap, closed: true }, { ...baseTask, messages: next }), 'closed');
  // 前缀被改写：报出第一个不一致的下标
  const rewritten = [{ role: 'user', content: '压缩摘要' }, ...next.slice(1)];
  assert.equal(idleDeltaRejectReason(snap, { ...baseTask, messages: rewritten }), 'prefix-mismatch@0');
  // 无新增消息
  assert.equal(idleDeltaRejectReason(snap, { ...baseTask, messages: baseMessages }), 'no-new-messages');
  // 只有尾部 system 提醒，没有新 user 消息
  const reminderOnly = [...baseMessages, { role: 'system', content: '提醒' }];
  assert.equal(idleDeltaRejectReason(snap, { ...baseTask, messages: reminderOnly }), 'tail-system-only');
});

test('clipDescription: 长描述截到上限并加省略号，空白折叠；短描述原样', () => {
  assert.equal(clipDescription('  a   b\tc  '), 'a b c');
  const long = 'x'.repeat(MAX_TOOL_DESCRIPTION_CHARS + 500);
  const clipped = clipDescription(long);
  assert.equal(clipped.length, MAX_TOOL_DESCRIPTION_CHARS);
  assert.ok(clipped.endsWith('…'));
  assert.equal(clipDescription(undefined), '');
});

test('toBridgeTools: 只注入核心工具并截断 description；非核心工具不进入 MCP schema', () => {
  const all = [
    { name: 'Bash', description: 'b'.repeat(2000), input_schema: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'Read', description: 'read', input_schema: { type: 'object', properties: {} } },
    { name: 'mcp__arbiter__batch_convert', description: 'long extra tool '.repeat(50), input_schema: { type: 'object', properties: {} } },
    { name: 'mcp__ai-memory__memory_query', description: 'extra', input_schema: { type: 'object', properties: {} } },
  ];
  const bridge = toBridgeTools(all);
  assert.deepEqual(bridge.map((t) => t.name), ['dsh_Bash', 'dsh_Read']);
  assert.ok(bridge[0].description.length <= MAX_TOOL_DESCRIPTION_CHARS);
  // 核心工具名集合里都应带 dsh_ 前缀，且不重复
  for (const t of bridge) assert.ok(t.name.startsWith(TOOL_PREFIX));
  assert.ok(CORE_MCP_TOOLS.includes('Bash'));
});

test('buildToolGuide: 核心工具写 MCP 注入说明，其余降级为文本清单；工具名原样出现', () => {
  const all = [
    { name: 'Bash', description: 'run command' },
    { name: 'Read', description: 'read file' },
    { name: 'mcp__arbiter__batch_convert', description: '批量转换文件。其余说明' },
    { name: 'mcp__ai-memory__memory_query', description: '查记忆' },
  ];
  const guide = buildToolGuide(all);
  assert.match(guide, /原生注入了 2 个核心工具：dsh_Bash、dsh_Read/);
  assert.match(guide, /此外还有 2 个本机工具/);
  assert.match(guide, /mcp__arbiter__batch_convert（批量转换文件）/);
  assert.match(guide, /mcp__ai-memory__memory_query（查记忆）/);
  // 全核心工具时不出现「此外还有」
  assert.ok(!buildToolGuide(all.slice(0, 2)).includes('此外还有'));
  // 空列表返回空串
  assert.equal(buildToolGuide([]), '');
});

test('resolveAcpWorkspace: 目录存在时原样返回，不存在或为空时回退到 fallback', () => {
  const cwd = process.cwd();
  assert.equal(resolveAcpWorkspace(cwd, '/fallback'), cwd);
  assert.equal(resolveAcpWorkspace('D:/__definitely_not_exists_credit_hub_workspace__', cwd), cwd);
  assert.equal(resolveAcpWorkspace('', cwd), cwd);
  assert.equal(resolveAcpWorkspace(undefined, cwd), cwd);
});

test('toBridgeTools / buildToolGuide: 兼容 OpenCode 全小写工具名，并在全未命中核心名时兜底注入', () => {
  const opencodeTools = [
    { name: 'bash', description: 'run shell' },
    { name: 'read', description: 'read file' },
    { name: 'glob', description: 'find files' },
    { name: 'list', description: 'list dir' },
    { name: 'apply_patch', description: 'apply patch' },
    { name: 'custom_plugin_tool', description: 'extra plugin' },
  ];
  const bridge = toBridgeTools(opencodeTools);
  assert.deepEqual(bridge.map((t) => t.name), ['dsh_bash', 'dsh_read', 'dsh_glob', 'dsh_list', 'dsh_apply_patch']);
  const guide = buildToolGuide(opencodeTools);
  assert.match(guide, /原生注入了 5 个核心工具：dsh_bash、dsh_read、dsh_glob、dsh_list、dsh_apply_patch/);
  assert.match(guide, /此外还有 1 个本机工具/);

  // 全部是未知命名时，兜底注入前 16 个，不出现 0 工具
  const customOnly = Array.from({ length: 20 }, (_, i) => ({ name: `my_tool_${i}`, description: 'custom' }));
  assert.equal(toBridgeTools(customOnly).length, 16);
});

test('isTransientPermissionUnavailable: 识别豆包 CLI 冷启动权限模式未就绪错误', () => {
  assert.equal(isTransientPermissionUnavailable(new Error('ACP -32602: 所选权限模式不可用。')), true);
  assert.equal(isTransientPermissionUnavailable('The requested permission mode is unavailable.'), true);
  assert.equal(isTransientPermissionUnavailable(new Error('ACP -32603: prompt too long')), false);
  assert.equal(isTransientPermissionUnavailable(null), false);
});

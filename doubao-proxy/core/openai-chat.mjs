/**
 * OpenAI Chat Completions codec：请求校验/解码为内部规范请求，响应与 SSE sink。
 * 纯逻辑 + 传入 res，不直接调用上游通道。
 */
import crypto from 'node:crypto';
import { RequestValidationError, PROTOCOLS, createCanonicalRequest, imageSourceFromUrl } from './request.mjs';

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
export const OPENAI_CHAT_IGNORED_PARAMS = Object.freeze([
  'temperature', 'top_p', 'frequency_penalty', 'presence_penalty', 'seed', 'logit_bias',
  'logprobs', 'top_logprobs', 'service_tier', 'safety_identifier',
  'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options', 'user', 'store', 'metadata',
]);
const SUPPORTED = new Set([
  'model', 'messages', 'stream', 'stream_options', 'tools', 'tool_choice', 'parallel_tool_calls',
  'max_tokens', 'max_completion_tokens', 'reasoning_effort', 'n',
]);

function fail(message, param = '', code = 'invalid_request') {
  throw new RequestValidationError(message, { param, code });
}
function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function contentBlocksOfParts(content, at, { allowImages = false } = {}) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) fail(`${at} 必须是字符串或内容块数组`, at);
  const blocks = [];
  content.forEach((part, j) => {
    const p = `${at}.${j}`;
    if (!isObject(part)) fail(`${p} 必须是对象`, p);
    if (part.type === 'image_url') {
      if (!allowImages) fail(`不支持 image_url：该角色内容不能包含图片（${p}）`, p);
      const raw = part.image_url;
      const url = typeof raw === 'string' ? raw : (isObject(raw) ? raw.url : undefined);
      if (typeof url !== 'string' || !url) fail(`${p}.image_url.url 必须是非空字符串`, `${p}.image_url`);
      if (isObject(raw) && raw.detail !== undefined && !['auto', 'low', 'high'].includes(raw.detail)) fail(`${p}.image_url.detail 必须是 auto/low/high`, `${p}.image_url.detail`);
      const r = imageSourceFromUrl(url);
      if (!r.ok) fail(r.message, `${p}.image_url`);
      blocks.push({ type: 'image', source: r.source });
      return;
    }
    if (part.type !== 'text' && part.type !== 'input_text' && part.type !== 'output_text') {
      fail(`不支持的内容块类型: ${String(part.type)}`, `${p}.type`);
    }
    if (typeof part.text !== 'string') fail(`${p}.text 必须是字符串`, `${p}.text`);
    blocks.push({ type: 'text', text: part.text });
  });
  const merged = [];
  for (const b of blocks) {
    if (b.type === 'text' && merged.length > 0 && merged[merged.length - 1].type === 'text') merged[merged.length - 1].text += b.text;
    else merged.push({ ...b });
  }
  return merged.length > 0 ? merged : [{ type: 'text', text: '' }];
}

function textOfParts(content, at) {
  return contentBlocksOfParts(content, at, { allowImages: false }).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function validateChatMessage(m, at) {
  if (!isObject(m)) fail(`${at} 必须是对象`, at);
  if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(m.role)) {
    fail(`${at}.role 必须是 system/developer/user/assistant/tool`, `${at}.role`);
  }
  if (m.name !== undefined && typeof m.name !== 'string') fail(`${at}.name 必须是字符串`, `${at}.name`);
  if (m.role === 'tool') {
    if (typeof m.tool_call_id !== 'string' || !m.tool_call_id) fail(`${at}.tool_call_id 必须是非空字符串`, `${at}.tool_call_id`);
    if (m.content === undefined || m.content === null) fail(`${at}.content 不能为空`, `${at}.content`);
    textOfParts(m.content, `${at}.content`);
    return;
  }
  if (m.role === 'assistant') {
    if (m.content !== undefined && m.content !== null) textOfParts(m.content, `${at}.content`);
    if (m.reasoning_content !== undefined && typeof m.reasoning_content !== 'string') fail(`${at}.reasoning_content 必须是字符串`, `${at}.reasoning_content`);
    if (m.tool_calls !== undefined) {
      if (!Array.isArray(m.tool_calls)) fail(`${at}.tool_calls 必须是数组`, `${at}.tool_calls`);
      m.tool_calls.forEach((tc, j) => {
        const p = `${at}.tool_calls.${j}`;
        if (!isObject(tc)) fail(`${p} 必须是对象`, p);
        if (typeof tc.id !== 'string' || !tc.id) fail(`${p}.id 必须是非空字符串`, `${p}.id`);
        if (tc.type !== 'function' || !isObject(tc.function)) fail(`${p} 必须是 function 工具调用`, p);
        if (typeof tc.function.name !== 'string' || !TOOL_NAME_RE.test(tc.function.name)) fail(`${p}.function.name 不合法`, `${p}.function.name`);
        if (typeof tc.function.arguments !== 'string') fail(`${p}.function.arguments 必须是 JSON 字符串`, `${p}.function.arguments`);
      });
    }
    if ((m.content === undefined || m.content === null) && !(Array.isArray(m.tool_calls) && m.tool_calls.length > 0)) {
      fail(`${at} 需要 content 或 tool_calls`, `${at}.content`);
    }
    return;
  }
  // system / developer / user
  if (m.content === undefined || m.content === null) fail(`${at}.content 不能为空`, `${at}.content`);
  contentBlocksOfParts(m.content, `${at}.content`, { allowImages: m.role === 'user' });
}

export function validateOpenAIChatRequest(payload) {
  if (!isObject(payload)) fail('请求体必须是 JSON 对象', '');
  for (const key of Object.keys(payload)) {
    if (SUPPORTED.has(key) || OPENAI_CHAT_IGNORED_PARAMS.includes(key)) continue;
    fail(`不支持的参数: ${key}`, key, 'unsupported_parameter');
  }
  if (typeof payload.model !== 'string' || !payload.model) fail('model 必须是非空字符串', 'model');
  if (payload.stream !== undefined && typeof payload.stream !== 'boolean') fail('stream 必须是布尔值', 'stream');
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) fail('messages 必须是非空数组', 'messages');
  payload.messages.forEach((m, i) => validateChatMessage(m, `messages.${i}`));
  if (payload.n !== undefined && payload.n !== 1) fail('n 仅支持 1', 'n', 'unsupported_parameter');
  for (const key of ['max_tokens', 'max_completion_tokens']) {
    if (payload[key] !== undefined && (!Number.isInteger(payload[key]) || payload[key] <= 0)) fail(`${key} 必须是正整数`, key);
  }
  if (payload.reasoning_effort !== undefined && (typeof payload.reasoning_effort !== 'string' || !payload.reasoning_effort.trim())) {
    fail('reasoning_effort 必须是非空字符串', 'reasoning_effort');
  }
  if (payload.parallel_tool_calls !== undefined && typeof payload.parallel_tool_calls !== 'boolean') {
    fail('parallel_tool_calls 必须是布尔值', 'parallel_tool_calls');
  }
  if (payload.stream_options !== undefined) {
    if (!isObject(payload.stream_options)) fail('stream_options 必须是对象', 'stream_options');
    for (const key of Object.keys(payload.stream_options)) {
      if (!['include_usage', 'include_obfuscation', 'continuous_usage_stats'].includes(key)) {
        fail(`不支持的 stream_options 字段: ${key}`, `stream_options.${key}`, 'unsupported_parameter');
      }
    }
    if (payload.stream_options.include_usage !== undefined && typeof payload.stream_options.include_usage !== 'boolean') {
      fail('stream_options.include_usage 必须是布尔值', 'stream_options.include_usage');
    }
  }
  if (payload.tools !== undefined) {
    if (!Array.isArray(payload.tools)) fail('tools 必须是数组', 'tools');
    payload.tools.forEach((tool, i) => {
      const at = `tools.${i}`;
      if (!isObject(tool) || tool.type !== 'function' || !isObject(tool.function)) fail(`${at} 必须是 function 工具`, at);
      const fn = tool.function;
      if (typeof fn.name !== 'string' || !TOOL_NAME_RE.test(fn.name)) fail(`${at}.function.name 必须匹配 /^[A-Za-z0-9_.:-]{1,128}$/`, `${at}.function.name`);
      if (fn.description !== undefined && typeof fn.description !== 'string') fail(`${at}.function.description 必须是字符串`, `${at}.function.description`);
      if (fn.parameters !== undefined && !isObject(fn.parameters)) fail(`${at}.function.parameters 必须是对象`, `${at}.function.parameters`);
    });
  }
  if (payload.tool_choice !== undefined) {
    const tc = payload.tool_choice;
    if (typeof tc === 'string') {
      if (!['auto', 'none', 'required'].includes(tc)) fail('tool_choice 必须是 auto/none/required 或函数对象', 'tool_choice');
    } else if (isObject(tc)) {
      if (tc.type !== 'function' || !isObject(tc.function) || typeof tc.function.name !== 'string' || !TOOL_NAME_RE.test(tc.function.name)) {
        fail('tool_choice.function.name 不合法', 'tool_choice');
      }
    } else fail('tool_choice 类型不合法', 'tool_choice');
  }
  return payload;
}

/** 工具参数容错解析：非 JSON 对象时包成 {raw} 或 {value}。 */
export function parseToolArguments(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return isObject(parsed) ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

export function decodeOpenAIChatRequest(payload) {
  validateOpenAIChatRequest(payload);
  const systemParts = [];
  const messages = [];
  for (const m of payload.messages) {
    if (m.role === 'system' || m.role === 'developer') {
      systemParts.push(textOfParts(m.content, 'messages.content'));
      continue;
    }
    if (m.role === 'user') {
      messages.push({ role: 'user', content: contentBlocksOfParts(m.content, 'messages.content', { allowImages: true }) });
      continue;
    }
    if (m.role === 'tool') {
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: textOfParts(m.content, 'messages.content') }] });
      continue;
    }
    // assistant
    const blocks = [];
    if (typeof m.reasoning_content === 'string' && m.reasoning_content) blocks.push({ type: 'thinking', thinking: m.reasoning_content, signature: '' });
    const text = (m.content === undefined || m.content === null) ? '' : textOfParts(m.content, 'messages.content');
    if (text) blocks.push({ type: 'text', text });
    for (const tc of m.tool_calls || []) blocks.push({ type: 'tool_use', id: tc.id, name: tc.function.name, input: parseToolArguments(tc.function.arguments) });
    if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
    messages.push({ role: 'assistant', content: blocks });
  }
  const tools = (payload.tools || []).map((t) => ({
    name: t.function.name,
    description: t.function.description || '',
    input_schema: t.function.parameters || { type: 'object', properties: {} },
  }));
  const effort = typeof payload.reasoning_effort === 'string' ? payload.reasoning_effort.trim() : '';
  const maxTokens = payload.max_completion_tokens ?? payload.max_tokens;
  const canonical = createCanonicalRequest({
    protocol: PROTOCOLS.OPENAI_CHAT, model: payload.model, system: systemParts.join('\n\n'), messages, tools,
    stream: payload.stream === true, maxTokens, effort, raw: payload,
  });
  canonical.__includeUsage = payload.stream_options?.include_usage === true;
  return canonical;
}

export function openAIChatUsage(inputTokens, outputTokens, cachedTokens = 0) {
  const input = Math.max(0, Number(inputTokens) || 0);
  const output = Math.max(0, Number(outputTokens) || 0);
  const cached = Math.max(0, Number(cachedTokens) || 0);
  const usage = { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
  if (cached > 0) usage.prompt_tokens_details = { cached_tokens: cached };
  return usage;
}

export function openaiErrorBody({ message = 'error', type = 'invalid_request_error', code = null, param = null } = {}) {
  const map = { upstream_error: 'server_error', api_error: 'server_error', authentication_error: 'invalid_request_error' };
  return { error: { message, type: map[type] || type, param: param ?? null, code: code ?? null } };
}

const CHAT_FINISH_REASON = { end_turn: 'stop', tool_use: 'tool_calls', max_tokens: 'length' };

function writeJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export function createOpenAIChatSink(res, { request = {}, includeUsage = request.__includeUsage === true, now = () => Date.now(), id = 'chatcmpl-' + crypto.randomBytes(12).toString('hex') } = {}) {
  const model = request.model;
  const created = Math.floor(now() / 1000);
  const streaming = request.stream === true;
  let started = false;
  let inputTokens = 1;
  let cachedTokens = 0;
  let toolIndex = 0;
  const emittedToolIds = new Set();
  const chunk = (choices, extra = {}) => ({ id, object: 'chat.completion.chunk', created, model, choices, ...extra });
  const writeData = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const ensureStarted = () => {
    if (started || !streaming) return;
    started = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    try { res.socket?.setNoDelay?.(true); } catch {}
    writeData(chunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]));
  };
  const emitTool = (block) => {
    emittedToolIds.add(block.id);
    writeData(chunk([{ index: 0, delta: { tool_calls: [{ index: toolIndex++, id: block.id, type: 'function', function: { name: block.name, arguments: JSON.stringify(block.input || {}) } }] }, finish_reason: null }]));
  };
  return {
    protocol: PROTOCOLS.OPENAI_CHAT,
    id,
    get started() { return started; },
    setInputTokens(n) {
      const v = Number(n);
      if (Number.isFinite(v) && v > 0) inputTokens = v;
    },
    setCachedTokens(n) {
      const v = Number(n);
      if (Number.isFinite(v) && v >= 0) cachedTokens = v;
    },
    start() { ensureStarted(); },
    thinking(delta) {
      if (!streaming || !delta) return;
      ensureStarted();
      writeData(chunk([{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }]));
    },
    text(delta) {
      if (!streaming || !delta) return;
      ensureStarted();
      writeData(chunk([{ index: 0, delta: { content: delta }, finish_reason: null }]));
    },
    toolUse(block) {
      if (!streaming || !block) return;
      ensureStarted();
      emitTool(block);
    },
    closeOpen() {},
    finish({ blocks = [], stopReason = 'end_turn', usage = {} } = {}) {
      const input = Math.max(0, Number(usage.inputTokens ?? inputTokens) || 0);
      const output = Math.max(0, Number(usage.outputTokens) || 0);
      const cached = Math.max(0, Number(usage.cachedTokens ?? cachedTokens) || 0);
      const toolBlocks = Array.isArray(blocks) ? blocks.filter((b) => b && b.type === 'tool_use') : [];
      if (streaming) {
        ensureStarted();
        for (const b of toolBlocks) if (!emittedToolIds.has(b.id)) emitTool(b);
        const finish = toolBlocks.length > 0 || stopReason === 'tool_use' ? 'tool_calls' : (CHAT_FINISH_REASON[stopReason] || 'stop');
        writeData(chunk([{ index: 0, delta: {}, finish_reason: finish }]));
        if (includeUsage) writeData(chunk([], { usage: openAIChatUsage(input, output, cached) }));
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text || '').join('');
      const thought = blocks.filter((b) => b.type === 'thinking').map((b) => b.thinking || '').join('');
      const message = { role: 'assistant', content: toolBlocks.length > 0 && !text ? null : text, reasoning_content: thought };
      if (toolBlocks.length > 0) {
        message.tool_calls = toolBlocks.map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input || {}) } }));
      }
      const finish = toolBlocks.length > 0 ? 'tool_calls' : (CHAT_FINISH_REASON[stopReason] || 'stop');
      writeJson(res, 200, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message, finish_reason: finish }], usage: openAIChatUsage(input, output, cached) });
    },
    error(status, { message = '', type = 'api_error', code = null, param = null } = {}) {
      const resolvedCode = code ?? (type === 'upstream_error' ? 'upstream_error' : type === 'api_error' ? 'internal_error' : null);
      writeJson(res, status, openaiErrorBody({ message, type, code: resolvedCode, param }));
    },
    streamError(message, { type = 'server_error', code = 'upstream_error' } = {}) {
      if (!started) return;
      try {
        writeData({ error: openaiErrorBody({ message: String(message || ''), type, code }).error });
        res.write('data: [DONE]\n\n');
        res.end();
      } catch { /* 连接已断 */ }
    },
    streamErrorEvent({ message = '', type = 'invalid_request_error', code = 'context_length_exceeded' } = {}) {
      if (!started) return;
      try {
        writeData({ error: openaiErrorBody({ message, type, code }).error });
        res.write('data: [DONE]\n\n');
        res.end();
      } catch { /* 连接已断 */ }
    },
  };
}

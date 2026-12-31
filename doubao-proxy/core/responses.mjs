/**
 * OpenAI Responses codec：请求校验/解码为内部规范请求，响应对象与 SSE 状态机 sink。
 * 纯逻辑 + 传入 res，不直接调用上游通道。
 */
import crypto from 'node:crypto';
import { RequestValidationError, PROTOCOLS, createCanonicalRequest, imageSourceFromUrl } from './request.mjs';
import { parseToolArguments, openaiErrorBody } from './openai-chat.mjs';

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TEXT_PART_TYPES = new Set(['text', 'input_text', 'output_text']);
export const RESPONSES_IGNORED_PARAMS = Object.freeze([
  'temperature', 'top_p', 'truncation', 'user', 'service_tier', 'safety_identifier',
  'prompt_cache_key', 'prompt_cache_retention', 'prompt_cache_options', 'metadata',
]);
const RESPONSES_SUPPORTED = new Set([
  'model', 'input', 'instructions', 'stream', 'store', 'include', 'reasoning',
  'max_output_tokens', 'tools', 'tool_choice', 'parallel_tool_calls', 'previous_response_id',
]);

function fail(message, param = '', code = 'invalid_request') {
  throw new RequestValidationError(message, { param, code });
}
function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function contentBlocks(content, at, { allowImages = false } = {}) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) fail(`${at} 必须是字符串或内容块数组`, at);
  const blocks = [];
  content.forEach((part, j) => {
    const p = `${at}.${j}`;
    if (!isObject(part)) fail(`${p} 必须是对象`, p);
    if (part.type === 'input_image') {
      if (!allowImages) fail(`不支持 input_image：该角色内容不能包含图片（${p}）`, p);
      const raw = part.image_url;
      const url = typeof raw === 'string' ? raw : (isObject(raw) ? raw.url : undefined);
      if (typeof url !== 'string' || !url) fail(`${p}.image_url 必须是非空字符串`, `${p}.image_url`);
      if (part.detail !== undefined && !['auto', 'low', 'high'].includes(part.detail)) fail(`${p}.detail 必须是 auto/low/high`, `${p}.detail`);
      const r = imageSourceFromUrl(url);
      if (!r.ok) fail(r.message, `${p}.image_url`);
      blocks.push({ type: 'image', source: r.source });
      return;
    }
    if (!TEXT_PART_TYPES.has(part.type)) fail(`不支持的 input 内容块类型: ${String(part.type)}`, `${p}.type`, 'unsupported_parameter');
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

function contentText(content, at) {
  return contentBlocks(content, at, { allowImages: false }).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

function isMessageItem(item) {
  return isObject(item) && (item.type === undefined || item.type === 'message')
    && ['user', 'assistant', 'system', 'developer'].includes(item.role);
}

function validateInputItem(item, at) {
  if (!isObject(item)) fail(`${at} 必须是对象`, at);
  if (isMessageItem(item)) {
    if (item.content === undefined || item.content === null) fail(`${at}.content 不能为空`, `${at}.content`);
    contentBlocks(item.content, `${at}.content`, { allowImages: item.role === 'user' });
    return;
  }
  if (item.type === 'function_call') {
    if (typeof item.call_id !== 'string' || !item.call_id) fail(`${at}.call_id 必须是非空字符串`, `${at}.call_id`);
    if (typeof item.name !== 'string' || !TOOL_NAME_RE.test(item.name)) fail(`${at}.name 不合法`, `${at}.name`);
    if (typeof item.arguments !== 'string') fail(`${at}.arguments 必须是 JSON 字符串`, `${at}.arguments`);
    return;
  }
  if (item.type === 'function_call_output') {
    if (typeof item.call_id !== 'string' || !item.call_id) fail(`${at}.call_id 必须是非空字符串`, `${at}.call_id`);
    if (item.output === undefined || item.output === null) fail(`${at}.output 不能为空`, `${at}.output`);
    contentText(item.output, `${at}.output`);
    return;
  }
  if (item.type === 'reasoning') {
    if (item.encrypted_content !== undefined && (typeof item.encrypted_content !== 'string' || !item.encrypted_content)) {
      fail(`${at}.encrypted_content 必须是非空字符串`, `${at}.encrypted_content`);
    }
    const hasSummary = Array.isArray(item.summary) && item.summary.length > 0;
    const hasContent = Array.isArray(item.content) && item.content.length > 0;
    if (!item.encrypted_content && !hasSummary && !hasContent) fail(`${at} 需要 encrypted_content 或思考文本`, at);
    for (const part of Array.isArray(item.summary) ? item.summary : []) {
      if (!isObject(part) || part.type !== 'summary_text' || typeof part.text !== 'string') fail(`${at}.summary 项必须是 summary_text`, `${at}.summary`);
    }
    for (const part of Array.isArray(item.content) ? item.content : []) {
      if (!isObject(part) || part.type !== 'reasoning_text' || typeof part.text !== 'string') fail(`${at}.content 项必须是 reasoning_text`, `${at}.content`);
    }
    return;
  }
  if (item.type === 'compaction') {
    if (typeof item.encrypted_content !== 'string' || !item.encrypted_content) fail(`${at}.encrypted_content 必须是非空字符串`, `${at}.encrypted_content`);
    return;
  }
  fail(`不支持的 input item 类型: ${String(item.type)}`, `${at}.type`, 'unsupported_parameter');
}

export function validateResponsesRequest(payload) {
  if (!isObject(payload)) fail('请求体必须是 JSON 对象', '');
  for (const key of Object.keys(payload)) {
    if (RESPONSES_SUPPORTED.has(key) || RESPONSES_IGNORED_PARAMS.includes(key)) continue;
    fail(`不支持的参数: ${key}`, key, 'unsupported_parameter');
  }
  if (typeof payload.model !== 'string' || !payload.model) fail('model 必须是非空字符串', 'model');
  if (payload.previous_response_id !== undefined && (typeof payload.previous_response_id !== 'string' || !payload.previous_response_id)) {
    fail('previous_response_id 必须是非空字符串', 'previous_response_id');
  }
  if (payload.stream !== undefined && typeof payload.stream !== 'boolean') fail('stream 必须是布尔值', 'stream');
  if (payload.store !== undefined && typeof payload.store !== 'boolean') fail('store 必须是布尔值', 'store');
  if (payload.instructions !== undefined && typeof payload.instructions !== 'string') fail('instructions 必须是字符串', 'instructions');
  if (payload.parallel_tool_calls !== undefined && typeof payload.parallel_tool_calls !== 'boolean') fail('parallel_tool_calls 必须是布尔值', 'parallel_tool_calls');
  if (typeof payload.input === 'string') {
    // R-M2-3：空字符串同样视为非法 input
    if (!payload.input) fail('input 必须是非空字符串或非空数组', 'input');
  } else if (!Array.isArray(payload.input) || payload.input.length === 0) {
    fail('input 必须是非空字符串或非空数组', 'input');
  } else {
    payload.input.forEach((item, i) => validateInputItem(item, `input.${i}`));
  }
  if (payload.include !== undefined) {
    if (!Array.isArray(payload.include)) fail('include 必须是字符串数组', 'include');
    for (const entry of payload.include) {
      if (typeof entry !== 'string') fail('include 必须是字符串数组', 'include');
      if (entry !== 'reasoning.encrypted_content') fail(`不支持的 include: ${entry}`, 'include', 'unsupported_parameter');
    }
  }
  if (payload.reasoning !== undefined && payload.reasoning !== null) {
    if (!isObject(payload.reasoning)) fail('reasoning 必须是对象', 'reasoning');
    for (const key of Object.keys(payload.reasoning)) {
      if (!['effort', 'summary', 'generate_summary'].includes(key)) fail(`不支持的 reasoning 字段: ${key}`, `reasoning.${key}`, 'unsupported_parameter');
    }
    if (payload.reasoning.effort !== undefined && (typeof payload.reasoning.effort !== 'string' || !payload.reasoning.effort.trim())) {
      fail('reasoning.effort 必须是非空字符串', 'reasoning.effort');
    }
  }
  if (payload.max_output_tokens !== undefined && (!Number.isInteger(payload.max_output_tokens) || payload.max_output_tokens <= 0)) {
    fail('max_output_tokens 必须是正整数', 'max_output_tokens');
  }
  if (payload.tools !== undefined) {
    if (!Array.isArray(payload.tools)) fail('tools 必须是数组', 'tools');
    payload.tools.forEach((tool, i) => {
      const at = `tools.${i}`;
      if (!isObject(tool) || tool.type !== 'function') fail(`${at} 必须是 function 工具`, at);
      if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) fail(`${at}.name 必须匹配 /^[A-Za-z0-9_.:-]{1,128}$/`, `${at}.name`);
      if (tool.description !== undefined && typeof tool.description !== 'string') fail(`${at}.description 必须是字符串`, `${at}.description`);
      if (tool.parameters !== undefined && !isObject(tool.parameters)) fail(`${at}.parameters 必须是对象`, `${at}.parameters`);
      if (tool.strict !== undefined && typeof tool.strict !== 'boolean') fail(`${at}.strict 必须是布尔值`, `${at}.strict`);
    });
  }
  if (payload.tool_choice !== undefined) {
    const tc = payload.tool_choice;
    if (typeof tc === 'string') {
      if (!['auto', 'none', 'required'].includes(tc)) fail('tool_choice 必须是 auto/none/required 或函数对象', 'tool_choice');
    } else if (isObject(tc)) {
      if (tc.type !== 'function' || typeof tc.name !== 'string' || !TOOL_NAME_RE.test(tc.name)) fail('tool_choice.name 不合法', 'tool_choice');
    } else fail('tool_choice 类型不合法', 'tool_choice');
  }
  return payload;
}

export function decodeResponsesRequest(payload, { previousMessages = [], decodeReplay = null } = {}) {
  validateResponsesRequest(payload);
  const systemParts = [];
  if (typeof payload.instructions === 'string' && payload.instructions) systemParts.push(payload.instructions);
  const rawItems = typeof payload.input === 'string' ? [{ type: 'message', role: 'user', content: payload.input }] : payload.input;
  const inputItems = rawItems.map((it) => JSON.parse(JSON.stringify(it)));
  const messages = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (isMessageItem(item)) {
      if (item.role === 'system' || item.role === 'developer') {
        systemParts.push(contentText(item.content, `input.${i}.content`));
        continue;
      }
      messages.push({
        role: item.role === 'assistant' ? 'assistant' : 'user',
        content: contentBlocks(item.content, `input.${i}.content`, { allowImages: item.role === 'user' }),
      });
      continue;
    }
    if (item.type === 'function_call') {
      messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: item.call_id, name: item.name, input: parseToolArguments(item.arguments) }] });
      continue;
    }
    if (item.type === 'function_call_output') {
      const out = typeof item.output === 'string' ? item.output : contentText(item.output, `input.${i}.output`);
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: item.call_id, content: out }] });
      continue;
    }
    if (item.type === 'reasoning') {
      if (item.encrypted_content) {
        if (typeof decodeReplay !== 'function') fail('reasoning encrypted_content 需要回放解密能力', `input.${i}.encrypted_content`);
        let decoded;
        try { decoded = decodeReplay(item); }
        catch (e) { fail(e?.message || 'invalid replay token', `input.${i}.encrypted_content`, 'invalid_replay_token'); }
        for (const m of decoded) messages.push(m);
      } else {
        const text = (Array.isArray(item.content) ? item.content : []).filter((p) => p?.type === 'reasoning_text').map((p) => p.text || '').join('')
          || (Array.isArray(item.summary) ? item.summary : []).filter((p) => p?.type === 'summary_text').map((p) => p.text || '').join('');
        if (text) messages.push({ role: 'assistant', content: [{ type: 'thinking', thinking: text, signature: '' }] });
      }
      continue;
    }
    if (item.type === 'compaction') {
      if (typeof decodeReplay !== 'function') fail('compaction 需要回放解密能力', `input.${i}.encrypted_content`, 'invalid_compaction');
      let decoded;
      try { decoded = decodeReplay(item); }
      catch (e) { fail(e?.message || 'invalid compaction token', `input.${i}.encrypted_content`, 'invalid_compaction'); }
      for (const m of decoded) messages.push(m);
      continue;
    }
  }
  const tools = (payload.tools || []).map((t) => ({
    name: t.name,
    description: t.description || '',
    input_schema: t.parameters || { type: 'object', properties: {} },
  }));
  const effort = typeof payload.reasoning?.effort === 'string' ? payload.reasoning.effort.trim() : '';
  const canonical = createCanonicalRequest({
    protocol: PROTOCOLS.OPENAI_RESPONSES, model: payload.model, system: systemParts.join('\n\n'), messages, tools,
    stream: payload.stream === true, maxTokens: payload.max_output_tokens, effort, raw: payload,
  });
  canonical.messages = [...previousMessages, ...messages];
  canonical.store = payload.store !== false;
  canonical.inputItems = inputItems;
  canonical.includeEncryptedReasoning = Array.isArray(payload.include) && payload.include.includes('reasoning.encrypted_content');
  canonical.__previousMessages = previousMessages;
  return canonical;
}

export function responsesUsage(usage = {}) {
  const input = Math.max(0, Number(usage.inputTokens) || 0);
  const output = Math.max(0, Number(usage.outputTokens) || 0);
  const cached = Math.max(0, Number(usage.cachedTokens) || 0);
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: input + output,
  };
}

function buildResponseOutputItems(blocks = []) {
  const items = [];
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'thinking' && b.thinking) {
      items.push({
        id: 'rs_' + crypto.randomBytes(12).toString('hex'), type: 'reasoning', status: 'completed',
        summary: [{ type: 'summary_text', text: b.thinking }],
        content: [{ type: 'reasoning_text', text: b.thinking }],
      });
    } else if (b.type === 'text' && b.text) {
      items.push({
        id: 'msg_' + crypto.randomBytes(12).toString('hex'), type: 'message', status: 'completed', role: 'assistant',
        content: [{ type: 'output_text', text: b.text, annotations: [] }],
      });
    } else if (b.type === 'tool_use') {
      items.push({
        id: 'fc_' + crypto.randomBytes(12).toString('hex'), type: 'function_call', status: 'completed',
        call_id: b.id, name: b.name, arguments: JSON.stringify(b.input || {}),
      });
    }
  }
  return items;
}

function finalizeResponse({ id, model, created, raw = {}, output = [], stopReason = 'end_turn', usage = {} }) {
  const incomplete = stopReason === 'max_tokens';
  return {
    id, object: 'response', created_at: created,
    status: incomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
    instructions: typeof raw.instructions === 'string' ? raw.instructions : null,
    model,
    output,
    parallel_tool_calls: raw.parallel_tool_calls !== false,
    tool_choice: raw.tool_choice ?? 'auto',
    tools: Array.isArray(raw.tools) ? raw.tools : [],
    max_output_tokens: Number.isInteger(raw.max_output_tokens) ? raw.max_output_tokens : null,
    usage: responsesUsage(usage),
  };
}

export function buildResponsesObject({ id = 'resp_' + crypto.randomBytes(12).toString('hex'), model = '', createdAt = Math.floor(Date.now() / 1000), blocks = [], stopReason = 'end_turn', usage = {}, raw = {} } = {}) {
  return finalizeResponse({ id, model, created: createdAt, raw, output: buildResponseOutputItems(blocks), stopReason, usage });
}

export function canonicalAssistantFromOutput(output = []) {
  const blocks = [];
  for (const item of Array.isArray(output) ? output : []) {
    if (!item) continue;
    if (item.type === 'reasoning') {
      const text = (item.content || []).filter((p) => p?.type === 'reasoning_text').map((p) => p.text || '').join('')
        || (item.summary || []).filter((p) => p?.type === 'summary_text').map((p) => p.text || '').join('');
      if (text) blocks.push({ type: 'thinking', thinking: text, signature: '' });
    } else if (item.type === 'message') {
      const text = (item.content || []).filter((p) => p?.type === 'output_text').map((p) => p.text || '').join('');
      if (text) blocks.push({ type: 'text', text });
    } else if (item.type === 'function_call') {
      blocks.push({ type: 'tool_use', id: item.call_id, name: item.name, input: parseToolArguments(item.arguments) });
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  return { role: 'assistant', content: blocks };
}

export function createResponsesSink(res, { request = {}, now = () => Date.now(), id = 'resp_' + crypto.randomBytes(12).toString('hex'), onFinish = null } = {}) {
  const model = request.model;
  const created = Math.floor(now() / 1000);
  const raw = request.__raw || {};
  const streaming = request.stream === true;
  let started = false;
  let sequence = 0;
  let inputTokens = 1;
  let cachedTokens = 0;
  let nextOutputIndex = 0;
  let open = null;
  const outputItems = [];

  const writeJson = (status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };
  const sendEvent = (type, data) => {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence++, ...data })}\n\n`);
  };
  const snapshot = (status, output, usage = null, error = null) => ({
    id, object: 'response', created_at: created, status, error, incomplete_details: null,
    instructions: typeof raw.instructions === 'string' ? raw.instructions : null,
    model, output,
    parallel_tool_calls: raw.parallel_tool_calls !== false,
    tool_choice: raw.tool_choice ?? 'auto',
    tools: Array.isArray(raw.tools) ? raw.tools : [],
    max_output_tokens: Number.isInteger(raw.max_output_tokens) ? raw.max_output_tokens : null,
    usage,
  });
  const ensureStarted = () => {
    if (started || !streaming) return;
    started = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    try { res.socket?.setNoDelay?.(true); } catch {}
    sendEvent('response.created', { response: snapshot('in_progress', []) });
    sendEvent('response.in_progress', { response: snapshot('in_progress', []) });
  };
  const newItemId = (prefix) => `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
  const closeOpen = () => {
    if (!open) return;
    const cur = open;
    open = null;
    if (cur.kind === 'reasoning') {
      sendEvent('response.reasoning_text.done', { item_id: cur.id, output_index: cur.index, content_index: 0, text: cur.text });
      const item = { id: cur.id, type: 'reasoning', status: 'completed', summary: [{ type: 'summary_text', text: cur.text }], content: [{ type: 'reasoning_text', text: cur.text }] };
      outputItems.push(item);
      sendEvent('response.output_item.done', { output_index: cur.index, item });
    } else {
      const part = { type: 'output_text', text: cur.text, annotations: [] };
      sendEvent('response.content_part.done', { item_id: cur.id, output_index: cur.index, content_index: 0, part });
      sendEvent('response.output_text.done', { item_id: cur.id, output_index: cur.index, content_index: 0, text: cur.text });
      const item = { id: cur.id, type: 'message', status: 'completed', role: 'assistant', content: [part] };
      outputItems.push(item);
      sendEvent('response.output_item.done', { output_index: cur.index, item });
    }
  };
  const openItem = (kind) => {
    closeOpen();
    const index = nextOutputIndex++;
    const itemId = newItemId(kind === 'reasoning' ? 'rs' : 'msg');
    const item = kind === 'reasoning'
      ? { id: itemId, type: 'reasoning', status: 'in_progress', summary: [], content: [] }
      : { id: itemId, type: 'message', status: 'in_progress', role: 'assistant', content: [] };
    sendEvent('response.output_item.added', { output_index: index, item });
    if (kind === 'message') {
      sendEvent('response.content_part.added', { item_id: itemId, output_index: index, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    }
    open = { kind, index, id: itemId, text: '' };
    return open;
  };
  const emitToolUse = (block) => {
    closeOpen();
    const index = nextOutputIndex++;
    const itemId = newItemId('fc');
    const args = JSON.stringify(block.input || {});
    sendEvent('response.output_item.added', { output_index: index, item: { id: itemId, type: 'function_call', status: 'in_progress', call_id: block.id, name: block.name, arguments: '' } });
    sendEvent('response.function_call_arguments.delta', { item_id: itemId, output_index: index, delta: args });
    sendEvent('response.function_call_arguments.done', { item_id: itemId, output_index: index, arguments: args });
    const item = { id: itemId, type: 'function_call', status: 'completed', call_id: block.id, name: block.name, arguments: args };
    outputItems.push(item);
    sendEvent('response.output_item.done', { output_index: index, item });
  };
  const applyOnFinish = (response) => {
    if (!onFinish) return response;
    try {
      const out = onFinish(response);
      if (out && typeof out === 'object' && out.object === 'response') return out;
    } catch { /* 缓存/回放封装失败不影响响应 */ }
    return response;
  };

  return {
    protocol: PROTOCOLS.OPENAI_RESPONSES,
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
      const cur = open && open.kind === 'reasoning' ? open : openItem('reasoning');
      cur.text += delta;
      sendEvent('response.reasoning_text.delta', { item_id: cur.id, output_index: cur.index, content_index: 0, delta });
    },
    text(delta) {
      if (!streaming || !delta) return;
      ensureStarted();
      const cur = open && open.kind === 'message' ? open : openItem('message');
      cur.text += delta;
      sendEvent('response.output_text.delta', { item_id: cur.id, output_index: cur.index, content_index: 0, delta });
    },
    toolUse(block) {
      if (!streaming || !block) return;
      ensureStarted();
      emitToolUse(block);
    },
    closeOpen() { if (started) closeOpen(); },
    finish({ blocks = [], stopReason = 'end_turn', usage = {} } = {}) {
      const input = Math.max(0, Number(usage.inputTokens ?? inputTokens) || 0);
      const output = Math.max(0, Number(usage.outputTokens) || 0);
      const cached = Math.max(0, Number(usage.cachedTokens ?? cachedTokens) || 0);
      const u = { inputTokens: input, outputTokens: output, cachedTokens: cached };
      let response;
      if (streaming) {
        ensureStarted();
        if (!open && outputItems.length === 0 && Array.isArray(blocks) && blocks.length > 0) {
          for (const b of blocks) {
            if (!b) continue;
            if (b.type === 'thinking' && b.thinking) { const cur = openItem('reasoning'); cur.text = b.thinking; closeOpen(); }
            else if (b.type === 'text' && b.text) { const cur = openItem('message'); cur.text = b.text; closeOpen(); }
            else if (b.type === 'tool_use') emitToolUse(b);
          }
        }
        closeOpen();
        response = finalizeResponse({ id, model, created, raw, output: outputItems.slice(), stopReason, usage: u });
        response = applyOnFinish(response);
        // onFinish 若封装了思考回放（encrypted_content），同步回已完成项，保证 response.completed 的 output 携带
        if (response && Array.isArray(response.output) && response.output.length === outputItems.length) {
          for (let k = 0; k < outputItems.length; k++) {
            if (response.output[k]?.encrypted_content && !outputItems[k].encrypted_content) {
              outputItems[k].encrypted_content = response.output[k].encrypted_content;
            }
          }
        }
        sendEvent(response.status === 'incomplete' ? 'response.incomplete' : 'response.completed', { response });
        res.end();
        return;
      }
      response = finalizeResponse({ id, model, created, raw, output: buildResponseOutputItems(blocks), stopReason, usage: u });
      response = applyOnFinish(response);
      writeJson(200, response);
    },
    error(status, { message = '', type = 'api_error', code = null, param = null } = {}) {
      const resolvedCode = code ?? (type === 'upstream_error' ? 'upstream_error' : type === 'api_error' ? 'internal_error' : null);
      writeJson(status, openaiErrorBody({ message, type, code: resolvedCode, param }));
    },
    streamError(message, { code = 'upstream_error' } = {}) {
      if (!started) return;
      try {
        closeOpen();
        const response = snapshot('failed', outputItems.slice(), null, { code, message: String(message || '') });
        sendEvent('response.failed', { response });
        res.end();
      } catch { /* 连接已断 */ }
    },
    streamErrorEvent({ message = '', type = 'invalid_request_error', code = null } = {}) {
      if (!started) return;
      try {
        closeOpen();
        const errCode = code || (type === 'invalid_request_error' ? 'invalid_request' : 'server_error');
        const response = snapshot('failed', outputItems.slice(), null, { code: errCode, message });
        sendEvent('response.failed', { response });
        res.end();
      } catch { /* 连接已断 */ }
    },
  };
}

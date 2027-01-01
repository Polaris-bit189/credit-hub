/**
 * 通用 OpenAI Chat Completions 兼容适配器：Anthropic Messages ⇄ OpenAI。
 *
 * 用于接入任意 OpenAI 兼容的免费额度源（火山方舟 Ark、智谱、DashScope 兼容模式、MiniMax 等），
 * 配置里 provider.type = "openai" 即启用；baseUrl 指向到 /v1 或 /api/v3 这一层，path 默认 /chat/completions。
 */
import crypto from 'node:crypto';
import { openaiUsageFields, anthropicUsageFields } from './usage.mjs';

export const STOP_REASON_MAP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'end_turn' };

/** Anthropic Messages 请求体 → OpenAI Chat Completions 请求体 */
export function anthropicToOpenAI(payload, modelOverride) {
  const model = modelOverride || payload.model || '';
  const messages = [];

  if (payload.system) {
    const sys = typeof payload.system === 'string'
      ? payload.system
      : Array.isArray(payload.system)
        ? payload.system.map((b) => (typeof b === 'string' ? b : b?.text || '')).filter(Boolean).join('\n')
        : '';
    if (sys) messages.push({ role: 'system', content: sys });
  }

  for (const m of payload.messages || []) {
    const role = m?.role === 'assistant' ? 'assistant' : 'user';
    const content = m?.content;

    if (typeof content === 'string') { messages.push({ role, content }); continue; }
    if (!Array.isArray(content)) continue;

    if (role === 'assistant') {
      let text = '';
      const toolCalls = [];
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text') text += b.text || '';
        else if (b.type === 'tool_use') {
          toolCalls.push({ id: b.id || 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function', function: { name: b.name || '', arguments: JSON.stringify(b.input ?? {}) } });
        }
      }
      if (!text && toolCalls.length === 0) continue;
      const out = { role: 'assistant', content: text };
      if (toolCalls.length) out.tool_calls = toolCalls;
      messages.push(out);
      continue;
    }

    const parts = [];
    let plainText = '';
    let hasNonText = false;
    const toolMsgs = [];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') { parts.push({ type: 'text', text: b.text || '' }); plainText += b.text || ''; }
      else if (b.type === 'image') {
        const src = b.source || {};
        const url = src.type === 'base64' ? `data:${src.media_type || 'image/png'};base64,${src.data || ''}` : (src.type === 'url' ? src.url || '' : '');
        if (url) { parts.push({ type: 'image_url', image_url: { url } }); hasNonText = true; }
      } else if (b.type === 'tool_result') {
        let t = b.content;
        if (Array.isArray(t)) t = t.map((x) => (typeof x === 'string' ? x : (x?.text || (x?.type === 'image' ? '[image]' : '')))).filter(Boolean).join('\n');
        else if (typeof t !== 'string') t = t == null ? '' : JSON.stringify(t);
        toolMsgs.push({ role: 'tool', tool_call_id: b.tool_use_id || '', content: t });
      }
    }
    for (const tm of toolMsgs) messages.push(tm);
    if (hasNonText) messages.push({ role: 'user', content: parts });
    else if (plainText) messages.push({ role: 'user', content: plainText });
    else if (toolMsgs.length === 0) messages.push({ role: 'user', content: '' });
  }

  const out = { model, messages, stream: !!payload.stream };
  if (typeof payload.max_tokens === 'number') out.max_tokens = payload.max_tokens;
  if (typeof payload.temperature === 'number') out.temperature = payload.temperature;
  if (typeof payload.top_p === 'number') out.top_p = payload.top_p;
  if (Array.isArray(payload.stop_sequences) && payload.stop_sequences.length) out.stop = payload.stop_sequences;

  if (Array.isArray(payload.tools) && payload.tools.length) {
    const tools = payload.tools.filter((t) => t && t.name && t.input_schema).map((t) => ({ type: 'function', function: { name: t.name, description: t.description || '', parameters: t.input_schema } }));
    if (tools.length) {
      out.tools = tools;
      const tc = payload.tool_choice;
      if (tc && typeof tc === 'object') {
        if (tc.type === 'auto') out.tool_choice = 'auto';
        else if (tc.type === 'any') out.tool_choice = 'required';
        else if (tc.type === 'none') out.tool_choice = 'none';
        else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: tc.name } };
      } else if (typeof tc === 'string') out.tool_choice = tc;
    }
  }
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

/** OpenAI 非流式响应 → Anthropic Message */
export function openAIToAnthropic(data, requestedModel) {
  const ch = data?.choices?.[0] || {};
  const msg = ch.message || {};
  const blocks = [];
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) blocks.push({ type: 'thinking', thinking: msg.reasoning_content, signature: '' });
  if (typeof msg.content === 'string' && msg.content.length) blocks.push({ type: 'text', text: msg.content });
  for (const tc of msg.tool_calls || []) {
    const name = tc.function?.name || tc.name || '';
    let input = {};
    try { const parsed = JSON.parse(tc.function?.arguments || '{}'); input = parsed && typeof parsed === 'object' ? parsed : { value: parsed }; }
    catch { input = { _raw: tc.function?.arguments || '' }; }
    blocks.push({ type: 'tool_use', id: tc.id || 'toolu_' + crypto.randomBytes(8).toString('hex'), name, input });
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  const hasTool = blocks.some((b) => b.type === 'tool_use');
  return {
    id: 'msg_' + String(data?.id || crypto.randomBytes(8).toString('hex')).replace(/[^a-zA-Z0-9_-]/g, ''),
    type: 'message', role: 'assistant', model: requestedModel,
    content: blocks,
    stop_reason: hasTool ? 'tool_use' : (STOP_REASON_MAP[ch.finish_reason] || 'end_turn'),
    stop_sequence: null,
    usage: { input_tokens: data?.usage?.prompt_tokens ?? 0, output_tokens: data?.usage?.completion_tokens ?? 0 },
  };
}

/**
 * OpenAI SSE 流 → Anthropic SSE 事件，直接写到 res（响应头也由这里写）。
 */
export async function relayOpenAIStream(upstream, res, { requestedModel = '', inputEstimate = 1, idleTimeoutMs = 0, controller, nowMs = () => Date.now(), startedAt = null } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  try { res.socket?.setNoDelay?.(true); } catch {}
  const send = (ev, data) => { try { res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`); } catch {} };

  const messageId = 'msg_' + crypto.randomBytes(10).toString('hex');
  send('message_start', { type: 'message_start', message: { id: messageId, type: 'message', role: 'assistant', model: requestedModel, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputEstimate, output_tokens: 0 } } });

  let nextIndex = 0;
  let open = null;
  const toolCalls = new Map();
  let finishReason = null;
  let usage = null;
  let textAcc = '';
  let thinkAcc = '';
  let ttftMs = null;
  let streamError = null;

  const closeOpen = () => { if (!open) return; send('content_block_stop', { type: 'content_block_stop', index: open.index }); open = null; };
  const ensureBlock = (type) => {
    if (open && open.type === type) return open;
    closeOpen();
    const index = nextIndex++;
    open = { type, index };
    send('content_block_start', { type: 'content_block_start', index, content_block: type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' } });
    return open;
  };

  const handleData = (payloadStr) => {
    if (payloadStr === '[DONE]') return true;
    let chunk;
    try { chunk = JSON.parse(payloadStr); } catch { return false; }
    if (chunk?.usage) usage = chunk.usage;
    for (const choice of chunk?.choices || []) {
      const delta = choice.delta || {};
      const rtext = (typeof delta.reasoning_content === 'string' && delta.reasoning_content) || (typeof delta.reasoning === 'string' && delta.reasoning) || '';
      if (rtext) { ensureBlock('thinking'); send('content_block_delta', { type: 'content_block_delta', index: open.index, delta: { type: 'thinking_delta', thinking: rtext } }); thinkAcc += rtext; }
      if (typeof delta.content === 'string' && delta.content) { ensureBlock('text'); send('content_block_delta', { type: 'content_block_delta', index: open.index, delta: { type: 'text_delta', text: delta.content } }); textAcc += delta.content; }
      for (const tc of delta.tool_calls || []) {
        const i = tc.index ?? 0;
        let t = toolCalls.get(i);
        if (!t) { t = { id: tc.id || 'toolu_' + crypto.randomBytes(8).toString('hex'), name: '', args: '' }; toolCalls.set(i, t); }
        if (tc.id) t.id = tc.id;
        if (tc.function?.name && !t.name) t.name = tc.function.name;
        if (tc.function?.arguments) t.args += tc.function.arguments;
      }
      if (choice.finish_reason) finishReason = choice.finish_reason;
    }
    return false;
  };

  const decoder = new TextDecoder();
  let buf = '';
  let idleTimer = null;
  const arm = () => {
    if (!(idleTimeoutMs > 0)) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { try { controller?.abort?.(new Error('stream_idle_timeout')); } catch {} }, idleTimeoutMs);
  };
  try {
    arm();
    const reader = upstream.body.getReader();
    let done = false;
    while (!done) {
      const { value, done: d } = await reader.read();
      if (d) break;
      arm();
      if (ttftMs === null && startedAt !== null) ttftMs = nowMs() - startedAt;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payloadStr = line.slice(5).trim();
        if (!payloadStr) continue;
        if (handleData(payloadStr)) { done = true; break; }
      }
    }
  } catch (e) {
    streamError = String(e?.message || e);
    if (!textAcc && !thinkAcc && toolCalls.size === 0) {
      send('error', { type: 'error', error: { type: 'api_error', message: '上游流中断: ' + streamError } });
      clearTimeout(idleTimer); try { res.end(); } catch {}
      return { usage: null, ttftMs, outcome: 'upstream_aborted', error: streamError };
    }
  } finally { clearTimeout(idleTimer); }

  closeOpen();
  const tools = [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t);
  for (const t of tools) {
    const index = nextIndex++;
    send('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: t.id, name: t.name, input: {} } });
    if (t.args) send('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: t.args } });
    send('content_block_stop', { type: 'content_block_stop', index });
  }
  const hasTool = tools.length > 0;
  const stopReason = hasTool ? 'tool_use' : (STOP_REASON_MAP[finishReason] || 'end_turn');
  const outTokens = usage?.completion_tokens ?? Math.max(1, Math.round((textAcc.length + thinkAcc.length) / 4));
  const inTokens = usage?.prompt_tokens ?? inputEstimate;
  send('message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { input_tokens: inTokens, output_tokens: outTokens } });
  send('message_stop', { type: 'message_stop' });
  try { res.end(); } catch {}
  const fields = usage ? openaiUsageFields(usage) : null;
  return {
    usage: fields || { inputTokens: inTokens, outputTokens: outTokens, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: inTokens + outTokens },
    ttftMs,
    outcome: streamError ? 'upstream_aborted' : 'ok',
    error: streamError || null,
  };
}

/* ===========================================================================
 * 反向适配：OpenAI Chat Completions 入站（/v1/chat/completions）→ Anthropic Messages
 * 让 Codex / OpenCode / Cursor 等 OpenAI 客户端也能直接接这个池。
 * =========================================================================== */

/** OpenAI Chat Completions 请求 → Anthropic Messages 请求 */
export function openAIToAnthropicRequest(payload, modelOverride) {
  const model = modelOverride || payload?.model || '';
  const out = { model, messages: [] };
  let system = '';
  for (const m of Array.isArray(payload?.messages) ? payload.messages : []) {
    if (!m || typeof m !== 'object') continue;
    const role = m.role;
    const content = m.content;
    if (role === 'system' || role === 'developer') {
      const t = typeof content === 'string' ? content : Array.isArray(content) ? content.map((x) => (typeof x === 'string' ? x : x?.text || '')).join('\n') : '';
      if (t) system += (system ? '\n' : '') + t;
      continue;
    }
    if (role === 'assistant') {
      const blocks = [];
      if (typeof content === 'string' && content) blocks.push({ type: 'text', text: content });
      else if (Array.isArray(content)) for (const x of content) { if (x?.type === 'text' && x.text) blocks.push({ type: 'text', text: x.text }); }
      for (const tc of m.tool_calls || []) {
        let input = {};
        try { const p = JSON.parse(tc.function?.arguments || '{}'); input = p && typeof p === 'object' ? p : { value: p }; } catch { input = {}; }
        blocks.push({ type: 'tool_use', id: tc.id || 'toolu_' + crypto.randomBytes(8).toString('hex'), name: tc.function?.name || '', input });
      }
      if (blocks.length) out.messages.push({ role: 'assistant', content: blocks });
      continue;
    }
    if (role === 'tool') {
      out.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: m.tool_call_id || '', content: typeof content === 'string' ? content : JSON.stringify(content ?? '') }] });
      continue;
    }
    // user
    if (typeof content === 'string') { out.messages.push({ role: 'user', content }); continue; }
    if (Array.isArray(content)) {
      const blocks = [];
      for (const x of content) {
        if (!x || typeof x !== 'object') continue;
        if (x.type === 'text' && typeof x.text === 'string') blocks.push({ type: 'text', text: x.text });
        else if (x.type === 'image_url') {
          const url = x.image_url?.url || '';
          const m2 = /^data:([^;]+);base64,(.*)$/.exec(url);
          if (m2) blocks.push({ type: 'image', source: { type: 'base64', media_type: m2[1], data: m2[2] } });
          else if (url) blocks.push({ type: 'image', source: { type: 'url', url } });
        }
      }
      if (blocks.length) out.messages.push({ role: 'user', content: blocks });
    }
  }
  if (system) out.system = system;
  if (typeof payload?.max_tokens === 'number') out.max_tokens = payload.max_tokens;
  else if (typeof payload?.max_completion_tokens === 'number') out.max_tokens = payload.max_completion_tokens;
  if (typeof payload?.temperature === 'number') out.temperature = payload.temperature;
  if (typeof payload?.top_p === 'number') out.top_p = payload.top_p;
  if (Array.isArray(payload?.stop) && payload.stop.length) out.stop_sequences = payload.stop;
  if (payload?.stream === true) out.stream = true;
  if (Array.isArray(payload?.tools) && payload.tools.length) {
    const tools = payload.tools.filter((t) => t && t.type === 'function' && t.function?.name).map((t) => ({
      name: t.function.name,
      description: t.function.description || '',
      input_schema: t.function.parameters && typeof t.function.parameters === 'object' ? t.function.parameters : { type: 'object', properties: {} },
    }));
    if (tools.length) out.tools = tools;
  }
  return out;
}

/** Anthropic Message → OpenAI Chat Completions 非流式响应 */
export function anthropicToOpenAIResponse(msg, model) {
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  let text = '';
  const toolCalls = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text') text += b.text || '';
    else if (b.type === 'tool_use') {
      toolCalls.push({ id: b.id || 'call_' + crypto.randomBytes(8).toString('hex'), type: 'function', function: { name: b.name || '', arguments: JSON.stringify(b.input ?? {}) } });
    }
  }
  const finish = toolCalls.length ? 'tool_calls' : (msg?.stop_reason === 'max_tokens' ? 'length' : 'stop');
  const message = { role: 'assistant', content: text || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return {
    id: 'chatcmpl-' + String(msg?.id || crypto.randomBytes(8).toString('hex')).replace(/[^a-zA-Z0-9_-]/g, ''),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: model || msg?.model || '',
    choices: [{ index: 0, message, finish_reason: finish }],
    usage: {
      prompt_tokens: msg?.usage?.input_tokens ?? 0,
      completion_tokens: msg?.usage?.output_tokens ?? 0,
      total_tokens: (msg?.usage?.input_tokens ?? 0) + (msg?.usage?.output_tokens ?? 0),
    },
  };
}

/** Anthropic SSE 流 → OpenAI chat.completion.chunk 流（写到 res） */
export async function relayAnthropicToOpenAIStream(upstream, res, { requestedModel = '', idleTimeoutMs = 0, controller, nowMs = () => Date.now(), startedAt = null } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  try { res.socket?.setNoDelay?.(true); } catch {}
  const send = (obj) => { try { res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch {} };
  const id = 'chatcmpl-' + crypto.randomBytes(8).toString('hex');
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null, usage) => {
    const o = { id, object: 'chat.completion.chunk', created, model: requestedModel, choices: [{ index: 0, delta, finish_reason: finish }] };
    if (usage) o.usage = usage;
    send(o);
  };
  chunk({ role: 'assistant', content: '' });
  let stopReason = null;
  let textAcc = '';
  let streamUsage = null;
  let streamError = null;
  let ttftMs = null;
  const streamStart = startedAt ?? nowMs();
  const toolCalls = new Map();
  const decoder = new TextDecoder();
  let buf = '';
  let idleTimer = null;
  const arm = () => {
    if (!(idleTimeoutMs > 0)) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { try { controller?.abort?.(new Error('stream_idle_timeout')); } catch {} }, idleTimeoutMs);
  };
  try {
    arm();
    const reader = upstream.body.getReader();
    let done = false;
    while (!done) {
      const { value, done: d } = await reader.read();
      if (d) break;
      arm();
      if (ttftMs === null) ttftMs = nowMs() - streamStart;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        let ev;
        try { ev = JSON.parse(raw); } catch { continue; }
        const type = ev.type;
        if (type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
          textAcc += ev.delta.text || '';
          chunk({ content: ev.delta.text || '' });
        } else if (type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
          const idx = ev.index ?? 0;
          const tc = { index: idx, id: ev.content_block.id || 'call_' + crypto.randomBytes(8).toString('hex'), name: ev.content_block.name || '', args: '' };
          toolCalls.set(idx, tc);
          chunk({ tool_calls: [{ index: idx, id: tc.id, type: 'function', function: { name: tc.name, arguments: '' } }] });
        } else if (type === 'content_block_delta' && ev.delta?.type === 'input_json_delta') {
          const idx = ev.index ?? 0;
          const tc = toolCalls.get(idx);
          if (tc) { tc.args += ev.delta.partial_json || ''; chunk({ tool_calls: [{ index: idx, function: { arguments: ev.delta.partial_json || '' } }] }); }
        } else if (type === 'message_start') {
          if (ev.message?.usage) streamUsage = { ...ev.message.usage, ...(streamUsage || {}) };
        } else if (type === 'message_delta') {
          if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
          if (ev.usage) streamUsage = { ...(streamUsage || {}), ...ev.usage };
        } else if (type === 'message_stop') {
          done = true;
          break;
        }
      }
    }
  } catch (e) { streamError = String(e?.message || e); /* 流中断：已发的内容保持 */ }
  finally { clearTimeout(idleTimer); }
  const hasTool = toolCalls.size > 0;
  const finish = hasTool ? 'tool_calls' : (stopReason === 'max_tokens' ? 'length' : 'stop');
  chunk({}, finish);
  const outTokens = Math.max(1, Math.round(textAcc.length / 4));
  send({ id, object: 'chat.completion.chunk', created, model: requestedModel, choices: [], usage: { prompt_tokens: 0, completion_tokens: outTokens, total_tokens: 0 } });
  try { res.write('data: [DONE]\n\n'); res.end(); } catch {}
  let usage = null;
  if (streamUsage) {
    const fields = anthropicUsageFields(streamUsage);
    // 上游 message_delta 只带 output_tokens 时，补齐一条可用记录（input 记 0，与 Anthropic 非流式嗅探同口径）
    if (fields) usage = fields;
  }
  return { usage, outcome: streamError ? 'upstream_aborted' : 'ok', ttftMs: ttftMs ?? null, ...(streamError ? { error: streamError } : {}) };
}

/**
 * OpenAI SSE 流 → OpenAI SSE 流（透传，仅把 chunk 里的 model 改成 requestedModel）。
 * 用于 /v1/chat/completions 打到 OpenAI 兼容上游（如 loomy）时，客户端看到的 model 名保持请求名。
 */
export async function relayOpenAIToOpenAIStream(upstream, res, { requestedModel = '', idleTimeoutMs = 0, controller } = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  try { res.socket?.setNoDelay?.(true); } catch {}
  const decoder = new TextDecoder();
  let buf = '';
  let idleTimer = null;
  let streamUsage = null;
  let streamError = null;
  const arm = () => {
    if (!(idleTimeoutMs > 0)) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => { try { controller?.abort?.(new Error('stream_idle_timeout')); } catch {} }, idleTimeoutMs);
  };
  const emitLine = (line) => {
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw) return;
    if (raw === '[DONE]') { try { res.write('data: [DONE]\n\n'); } catch {} return; }
    let chunk;
    try { chunk = JSON.parse(raw); } catch { try { res.write(line + '\n\n'); } catch {} return; }
    if (chunk?.usage) streamUsage = chunk.usage;
    if (requestedModel) chunk.model = requestedModel;
    try { res.write('data: ' + JSON.stringify(chunk) + '\n\n'); } catch {}
  };
  try {
    arm();
    const reader = upstream.body.getReader();
    let done = false;
    while (!done) {
      const { value, done: d } = await reader.read();
      if (d) break;
      arm();
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        emitLine(line);
        if (line.trim() === 'data: [DONE]') { done = true; break; }
      }
    }
    if (buf.trim()) emitLine(buf.trim());
  } catch (e) { streamError = String(e?.message || e); /* 流中断 */ }
  finally { clearTimeout(idleTimer); }
  try { res.end(); } catch {}
  let usage = null;
  if (streamUsage) {
    const fields = openaiUsageFields(streamUsage);
    if (fields) usage = fields;
  }
  return { usage, outcome: streamError ? 'upstream_aborted' : 'ok', ...(streamError ? { error: streamError } : {}) };
}

/**
 * 请求参数校验：Anthropic Messages（M1）+ OpenAI Chat / Responses（M2）。纯函数、无 IO。
 *
 * 策略：结构错误直接 400 并给 param 点路径；Anthropic 中本模块不处理但客户端常传的参数
 * 记入 IGNORED_ANTHROPIC_PARAMS（原样透传、由通道忽略）；未知 content block 类型显式拒绝，
 * 避免静默丢内容；image block 由 validateAnthropicImageSource 校验 source（base64/URL、大小与魔数，规则见 core/request.mjs）。
 */
import { RequestValidationError, validateAnthropicImageSource } from './core/request.mjs';
export { RequestValidationError };

export const ANTHROPIC_SUPPORTED_BLOCKS = new Set(['text', 'thinking', 'redacted_thinking', 'tool_use', 'tool_result', 'image']);
export const IGNORED_ANTHROPIC_PARAMS = Object.freeze([
  'temperature', 'top_p', 'top_k', 'stop_sequences', 'metadata', 'service_tier', 'frequency_penalty', 'presence_penalty',
]);

export function isIgnoredAnthropicParam(name) {
  return IGNORED_ANTHROPIC_PARAMS.includes(name);
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fail(message, param = '', code = 'invalid_request') {
  throw new RequestValidationError(message, { param, code });
}

const TOOL_NAME_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

function validateBlock(block, msgIndex, blockIndex) {
  const at = `messages.${msgIndex}.content.${blockIndex}`;
  if (!isPlainObject(block)) fail(`${at} 必须是对象`, at);
  if (typeof block.type !== 'string' || block.type === '') fail(`${at}.type 必须是非空字符串`, `${at}.type`);
  if (!ANTHROPIC_SUPPORTED_BLOCKS.has(block.type)) fail(`不支持的 content block 类型: ${block.type}`, `${at}.type`);
  switch (block.type) {
    case 'image': {
      const checked = validateAnthropicImageSource(block.source);
      if (!checked.ok) fail(checked.message, `${at}.type`);
      break;
    }
    case 'text':
      if (typeof block.text !== 'string') fail(`${at}.text 必须是字符串`, `${at}.text`);
      break;
    case 'thinking':
    case 'redacted_thinking':
      if (block.thinking !== undefined && typeof block.thinking !== 'string') fail(`${at}.thinking 必须是字符串`, `${at}.thinking`);
      break;
    case 'tool_use':
      if (typeof block.id !== 'string' || block.id === '') fail(`${at}.id 必须是非空字符串`, `${at}.id`);
      if (typeof block.name !== 'string' || block.name === '') fail(`${at}.name 必须是非空字符串`, `${at}.name`);
      if (block.input !== undefined && !isPlainObject(block.input)) fail(`${at}.input 必须是对象`, `${at}.input`);
      break;
    case 'tool_result':
      if (typeof block.tool_use_id !== 'string' || block.tool_use_id === '') fail(`${at}.tool_use_id 必须是非空字符串`, `${at}.tool_use_id`);
      if (block.content !== undefined && typeof block.content !== 'string' && !Array.isArray(block.content)) {
        fail(`${at}.content 必须是字符串或块数组`, `${at}.content`);
      }
      break;
    default:
      break;
  }
}

/**
 * 校验 Anthropic /v1/messages 请求体；通过时原样返回 payload。
 * @param {any} payload
 */
export function validateAnthropicMessages(payload) {
  if (!isPlainObject(payload)) fail('请求体必须是 JSON 对象', '');
  if (payload.model !== undefined && typeof payload.model !== 'string') fail('model 必须是字符串', 'model');
  if (payload.stream !== undefined && typeof payload.stream !== 'boolean') fail('stream 必须是布尔值', 'stream');
  if (payload.max_tokens !== undefined && (!Number.isInteger(payload.max_tokens) || payload.max_tokens <= 0)) {
    fail('max_tokens 必须是正整数', 'max_tokens');
  }
  if (payload.system !== undefined && typeof payload.system !== 'string' && !Array.isArray(payload.system)) {
    fail('system 必须是字符串或块数组', 'system');
  }
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) {
    fail('messages 必须是非空数组', 'messages');
  }
  payload.messages.forEach((msg, i) => {
    const at = `messages.${i}`;
    if (!isPlainObject(msg)) fail(`${at} 必须是对象`, at);
    if (!['user', 'assistant', 'system'].includes(msg.role)) fail(`${at}.role 必须是 user/assistant/system`, `${at}.role`);
    const content = msg.content;
    if (typeof content === 'string') return;
    if (!Array.isArray(content)) fail(`${at}.content 必须是字符串或块数组`, `${at}.content`);
    content.forEach((block, j) => validateBlock(block, i, j));
  });
  if (payload.tools !== undefined) {
    if (!Array.isArray(payload.tools)) fail('tools 必须是数组', 'tools');
    payload.tools.forEach((tool, i) => {
      const at = `tools.${i}`;
      if (!isPlainObject(tool)) fail(`${at} 必须是对象`, at);
      if (typeof tool.name !== 'string' || !TOOL_NAME_RE.test(tool.name)) fail(`${at}.name 必须匹配 /^[A-Za-z0-9_.:-]{1,128}$/`, `${at}.name`);
      if (tool.input_schema !== undefined && !isPlainObject(tool.input_schema)) fail(`${at}.input_schema 必须是对象`, `${at}.input_schema`);
    });
  }
  return payload;
}

import { validateOpenAIChatRequest, OPENAI_CHAT_IGNORED_PARAMS, openaiErrorBody } from './core/openai-chat.mjs';
import { validateResponsesRequest, RESPONSES_IGNORED_PARAMS } from './core/responses.mjs';

export { validateOpenAIChatRequest, validateResponsesRequest, OPENAI_CHAT_IGNORED_PARAMS, RESPONSES_IGNORED_PARAMS };

/** 按协议分发请求体校验（M2：Anthropic / OpenAI Chat / OpenAI Responses）。 */
export function validateProtocolRequest(protocol, payload) {
  if (protocol === 'anthropic') return validateAnthropicMessages(payload);
  if (protocol === 'openai-chat') return validateOpenAIChatRequest(payload);
  if (protocol === 'openai-responses') return validateResponsesRequest(payload);
  throw new Error(`未知协议: ${protocol}`);
}

/** 统一错误体：Anthropic 保持 {type:'error',error:{...}}；OpenAI 两协议用 {error:{message,type,param,code}}。 */
export function protocolErrorBody(protocol, status, { message = 'error', type, code = null, param = null } = {}) {
  if (protocol === 'anthropic') {
    const errType = type || (status === 401 ? 'authentication_error' : status === 400 ? 'invalid_request_error' : status === 404 ? 'not_found_error' : 'api_error');
    const error = { type: errType, message };
    if (param) error.param = param;
    if (code) error.code = code;
    return { type: 'error', error };
  }
  return openaiErrorBody({ message, type: type || (status === 401 ? 'authentication_error' : 'invalid_request_error'), code, param });
}

/**
 * 上游请求构造：把「OpenAI 兼容 / Anthropic 兼容」两种 provider 的 URL、请求头、请求体拼装收在一处。
 * 自检探活（probeProvider）和真实路由（/v1/messages 主循环）都走这里，避免两处各拼一套慢慢走样。
 */
import { upstreamHeaders } from './upstream.mjs';
import { anthropicToOpenAI } from './openai-adapter.mjs';

export function isOpenAIProvider(pv) {
  return pv?.type === 'openai';
}

export function upstreamUrl(pv, suffix) {
  return String(pv.baseUrl).replace(/\/+$/, '') + suffix;
}

/** OpenAI 兼容上游的默认 chat 路径：baseUrl 已带 /v1 或 /v3 时只拼 /chat/completions */
export function openaiChatPath(baseUrl) {
  const b = String(baseUrl || '').replace(/\/+$/, '');
  return /\/v\d+$/.test(b) ? '/chat/completions' : '/v1/chat/completions';
}

/**
 * 构造一次上游请求（不动网络，纯拼装）。
 * - OpenAI 兼容：{baseUrl}(+pv.path | 默认 chat 路径) + Bearer token + anthropic→openai 请求体转换
 * - Anthropic 兼容：{baseUrl}/v1/messages + upstreamHeaders（透传客户端 anthropic-version/beta/x-app + 账号提示头）
 * @param {object} opts
 * @param {object} opts.pv provider 配置
 * @param {string} opts.token 本次使用的凭据（apiKey 或账号池 token）
 * @param {object} opts.body Anthropic 格式请求体（model 已填好）
 * @param {{headers?: object}} [opts.clientReq] 客户端原始请求（探活时传 { headers: {} } 即可）
 * @param {string|null} [opts.accountHint] 会话粘性账号提示（仅 Anthropic 兼容路径使用）
 */
export function buildProviderRequest({ pv, token, body, clientReq = { headers: {} }, accountHint = null }) {
  if (isOpenAIProvider(pv)) {
    return {
      isOpenAI: true,
      url: upstreamUrl(pv, pv.path || openaiChatPath(pv.baseUrl)),
      headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token, ...(pv.extraHeaders || {}) },
      payload: anthropicToOpenAI(body, body.model),
    };
  }
  return {
    isOpenAI: false,
    url: upstreamUrl(pv, '/v1/messages'),
    headers: upstreamHeaders(clientReq, token, accountHint, pv.accountHeader || 'x-doubao-account'),
    payload: body,
  };
}
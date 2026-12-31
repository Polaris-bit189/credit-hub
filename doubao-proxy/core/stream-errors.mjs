/**
 * 流式上游失败的收尾策略：按协议分流，避免 OpenAI 协议把失败报成正常结束或悬挂响应。
 */

/** 流式请求中途失败：已开流走协议错误帧；未开流且响应头未发出则直接回 502 错误并结束响应。 */
export function finishChatStreamError(sink, message, { res = null } = {}) {
  const msg = String(message || '');
  if (sink.started) {
    try { sink.streamError(msg); } catch { /* 连接已断 */ }
    return;
  }
  if (res && res.headersSent) {
    try { res.end(); } catch { /* 连接已断 */ }
    return;
  }
  try { sink.error(502, { type: 'upstream_error', message: msg }); } catch { /* 连接已断 */ }
}

/** ACP 通道流式上游失败：Anthropic 维持 M1 的空 finish（含 usage 估算），OpenAI 两协议走协议错误帧。 */
export function finishAcpStreamError(sink, { message = '', usage = {}, res = null } = {}) {
  if (sink.protocol === 'anthropic') {
    sink.finish({ blocks: [], stopReason: 'end_turn', usage });
    return;
  }
  finishChatStreamError(sink, message, { res });
}

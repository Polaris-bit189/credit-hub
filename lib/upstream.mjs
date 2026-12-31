/**
 * 上游调用：带「等响应头超时」和「流空闲超时」的 fetch，并且把客户端断开传播成上游 abort
 * （客户端走了就立刻取消上游请求，不再白跑 / 白扣额度）。
 */

export function upstreamHeaders(req, apiKey, accountHint = null, accountHeader = 'x-doubao-account') {
  const h = {
    'content-type': 'application/json',
    'anthropic-version': req.headers['anthropic-version'] || '2023-06-01',
  };
  if (req.headers['anthropic-beta']) h['anthropic-beta'] = req.headers['anthropic-beta'];
  if (req.headers['x-app'] === 'cli') h['x-app'] = 'cli';
  // 会话粘性：把「偏好账号」传给下游（仅 doubao 等支持账号提示头的 provider 使用）
  if (accountHint && accountHeader) h[accountHeader] = String(accountHint);
  h['x-api-key'] = apiKey;
  h['authorization'] = 'Bearer ' + apiKey;
  return h;
}

/**
 * 发起上游请求（拿到响应头即返回）。
 * @returns {Promise<{response: Response, controller: AbortController, abortReason: () => string|null, detach: () => void}>}
 */
export async function sendUpstream({ url, headers, payload, clientSignal, headersTimeoutMs = 600000 }) {
  const controller = new AbortController();
  let reason = null;
  const onClientAbort = () => {
    reason = reason || 'client_closed';
    try { controller.abort(new Error('client_closed')); } catch {}
  };
  if (clientSignal) {
    if (clientSignal.aborted) onClientAbort();
    else clientSignal.addEventListener('abort', onClientAbort, { once: true });
  }
  const detach = () => { try { clientSignal?.removeEventListener('abort', onClientAbort); } catch {} };

  let headerTimer = null;
  if (headersTimeoutMs > 0) {
    headerTimer = setTimeout(() => {
      reason = reason || 'headers_timeout';
      try { controller.abort(new Error('upstream_headers_timeout')); } catch {}
    }, headersTimeoutMs);
  }
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return { response, controller, abortReason: () => reason, detach };
  } catch (err) {
    detach();
    const msg = reason === 'headers_timeout'
      ? `upstream headers timeout after ${headersTimeoutMs}ms`
      : reason === 'client_closed'
        ? 'client closed'
        : String(err?.cause?.message || err?.message || err);
    const e = new Error(msg);
    e.reason = reason || 'network';
    throw e;
  } finally {
    clearTimeout(headerTimer);
  }
}

/** 读错误响应体（截断，避免大响应占内存） */
export async function readErrorDetail(response, limit = 2000) {
  try {
    const text = await response.text();
    return String(text || '').slice(0, limit);
  } catch {
    return '';
  }
}

/**
 * 把上游响应体原样透传给客户端（支持背压；空闲超过 idleTimeoutMs 主动 abort 上游）。
 * 流一旦开始就无法换源，任何异常都只是结束本次响应。
 */
export async function pipeUpstreamResponse(response, res, { controller, idleTimeoutMs = 0, onChunk, onFirstChunk } = {}) {
  const reader = response.body?.getReader?.();
  if (!reader) {
    try { res.end(); } catch {}
    return { bytes: 0, idleTimedOut: false };
  }
  let timer = null;
  let bytes = 0;
  let idleTimedOut = false;
  let sawFirst = false;
  const arm = () => {
    if (!(idleTimeoutMs > 0)) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      idleTimedOut = true;
      try { controller?.abort(new Error('stream_idle_timeout')); } catch {}
      try { reader.cancel().catch(() => {}); } catch {}
    }, idleTimeoutMs);
  };
  try {
    arm();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      arm();
      if (!sawFirst) {
        sawFirst = true;
        try { onFirstChunk?.(); } catch {}
      }
      try { onChunk?.(value); } catch {}
      bytes += value?.length || 0;
      if (res.destroyed || res.writableEnded) {
        try { await reader.cancel(); } catch {}
        break;
      }
      const ok = res.write(Buffer.from(value));
      if (!ok) {
        await new Promise((resolve) => {
          res.once('drain', resolve);
          res.once('close', resolve);
        });
      }
    }
  } catch {
    // 客户端断开 / 空闲超时 / 上游中断：无法换源，直接收尾
  } finally {
    clearTimeout(timer);
    try { res.end(); } catch {}
  }
  return { bytes, idleTimedOut };
}
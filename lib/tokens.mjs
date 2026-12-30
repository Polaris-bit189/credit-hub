/**
 * Token 估算（本地粗估，无第三方 tokenizer）。
 * 有些上游不回传真实 usage（豆包直连/ACP），各家各自估算口径还不一致：
 * 统一到这一份，供 count_tokens 端点、上下文窗口路由、响应 usage 估算共用。
 */

/** 按字符粗估：CJK ≈ 0.7 token/字，其他非 ASCII ≈ 0.7，ASCII ≈ 0.25 字符/token */
export function estimateTokens(text, { cjkWeight = 0.7 } = {}) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0, ascii = 0, other = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp < 0x80) ascii++;
    else if ((cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xff00 && cp <= 0xffef)) cjk++;
    else other++;
  }
  return Math.round(cjk * cjkWeight + other * 0.7 + ascii / 4);
}

/** 把 Anthropic Messages 请求体拼成用于估算的一段文本（system + messages + tools） */
export function requestText(payload) {
  const parts = [];
  const p = payload || {};
  if (p.system) {
    if (typeof p.system === 'string') parts.push(p.system);
    else if (Array.isArray(p.system)) parts.push(p.system.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n'));
  }
  const msgs = Array.isArray(p.messages) ? p.messages : [];
  for (const m of msgs) {
    const c = m?.content;
    if (typeof c === 'string') { parts.push(c); continue; }
    if (!Array.isArray(c)) continue;
    for (const b of c) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') parts.push(b.text || '');
      else if (b.type === 'thinking') parts.push(b.thinking || '');
      else if (b.type === 'tool_use') parts.push(String(b.name || '') + JSON.stringify(b.input || {}));
      else if (b.type === 'tool_result') {
        const t = b.content;
        if (typeof t === 'string') parts.push(t);
        else if (Array.isArray(t)) for (const x of t) parts.push(typeof x === 'string' ? x : (x?.text || ''));
      }
    }
  }
  if (Array.isArray(p.tools) && p.tools.length) parts.push(JSON.stringify(p.tools));
  return parts.join('\n');
}

/** 请求体的输入 token 估算（至少 1） */
export function estimateRequestTokens(payload) {
  return Math.max(1, estimateTokens(requestText(payload)));
}
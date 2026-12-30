/**
 * 会话粘性：把「同一对话」尽量固定到同一个上游 provider + 账号。
 *
 * 为什么需要：下游代理（豆包多账号）每次按余额挑号；同一对话频繁换号会让上游前缀缓存失效、
 * 还会更快撞到单账号限流。这里记住 conversation key → (provider, account)，下次优先请求原账号。
 *
 * 会话键来源（优先级从高到低）：
 *   1. 请求头 x-conversation-id / x-session-id / x-chat-id / x-thread-id
 *   2. payload.metadata.user_id（Claude Code 会带）
 *   3. 首条 user 消息内容的哈希（无显式 ID 时的兜底）
 * 条目带 TTL，避免长跑进程无限增长。
 */

/** FNV-1a 短哈希（不用于安全场景） */
export function hashCode(text) {
  let h = 0x811c9dc5;
  const s = String(text || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

function normalize(v) {
  if (typeof v !== "string") return "";
  // 兼容数组形态（Node 多值头）
  const s = Array.isArray(v) ? String(v[0] || "") : v;
  return s.trim();
}

function firstUserText(payload) {
  const msgs = payload && Array.isArray(payload.messages) ? payload.messages : [];
  for (const m of msgs) {
    if (!m || m.role !== "user") continue;
    const c = m.content;
    if (typeof c === "string") return c.slice(0, 500);
    if (Array.isArray(c)) {
      for (const b of c) {
        if (b && b.type === "text" && typeof b.text === "string" && b.text.trim()) return b.text.slice(0, 500);
        if (typeof b === "string" && b.trim()) return b.slice(0, 500);
      }
    }
  }
  return "";
}

/** 从请求里推算稳定的会话键；推不出返回空串 */
export function conversationKey(req, payload) {
  const h = (req && req.headers) || {};
  for (const name of ["x-conversation-id", "x-session-id", "x-chat-id", "x-thread-id"]) {
    const v = normalize(h[name]);
    if (v) return "h:" + v;
  }
  const meta = payload && payload.metadata && typeof payload.metadata === "object" ? payload.metadata : null;
  const uid = normalize(meta && (meta.user_id || meta.userId || meta.session_id || meta.sessionId));
  if (uid) return "u:" + uid;
  const first = firstUserText(payload);
  if (first) return "t:" + hashCode(first);
  return "";
}

export function createStickiness({ ttlMs = 30 * 60 * 1000, maxEntries = 2000, now = () => Date.now() } = {}) {
  const map = new Map(); // key -> { provider, account, at }

  function prune() {
    if (map.size <= maxEntries) return;
    const t = now();
    for (const [k, v] of map) {
      if (t - v.at > ttlMs) map.delete(k);
    }
    // 仍超限：丢最老的
    while (map.size > maxEntries) {
      const oldest = map.keys().next().value;
      map.delete(oldest);
    }
  }

  return {
    /** 取会话绑定（provider/account）；过期/无记录返回 null */
    get(key) {
      if (!key) return null;
      const hit = map.get(key);
      if (!hit) return null;
      if (now() - hit.at > ttlMs) { map.delete(key); return null; }
      return { provider: hit.provider, account: hit.account };
    },
    /** 记录/刷新会话绑定 */
    set(key, provider, account) {
      if (!key || !provider) return;
      map.delete(key);
      map.set(key, { provider, account: account || "", at: now() });
      prune();
    },
    clear() { map.clear(); },
    snapshot() {
      const out = {};
      const t = now();
      for (const [k, v] of map) {
        if (t - v.at <= ttlMs) out[k] = { provider: v.provider, account: v.account, ageMs: t - v.at };
      }
      return out;
    },
    get size() { return map.size; },
  };
}

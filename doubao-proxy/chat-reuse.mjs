/**
 * 豆包直连 Chat 通道的「服务端会话复用」纯函数（对标 acp-runner 的 idleDeltaFor）。
 *
 * /chat/completion 按 conversation_id 在服务端维护会话历史（官方 CLI 的多轮就是这么续的，
 * 见 _scratch/dsh-connect-doubao-cli/docs/cli-api-analysis.md §6.1/§5.2）：
 *   - 首轮：need_create_conversation=true + 全量压平提示词，SSE_ACK/消息快照里带回
 *     conversation_id / section_id / message_index；
 *   - 后续同对话轮次：只发新增的非 assistant 消息文本（renderChatDelta），带
 *     conversation_id / last_section_id / last_message_index，need_create_conversation=false，
 *     unique_key 每轮新生成（沿用上一轮的会被服务端回放上一轮缓存流）。
 *
 * 复用判定条件与 ACP 一致：账号 / 工具清单 / 系统提示词指纹相同，且新请求的 messages 是
 * 会话已消费消息的严格前缀延伸（结尾是 user 消息，尾部 system 提醒跳过但随增量发出）。
 */
import { createHash } from 'node:crypto'
import { hashMessages, sysFingerprint } from './acp-runner.js'
import { renderChatDelta } from './messages-format.mjs'

const sha1 = (text) => createHash('sha1').update(String(text)).digest('hex')

/** 会话闲置多久后不再复用（毫秒）。 */
export const CHAT_IDLE_MS = 10 * 60 * 1000
/** 最多保留多少条可复用会话（LRU 淘汰）。 */
export const MAX_CHAT_CONVERSATIONS = 16

/** Chat 提示词里的工具清单指纹（与 anthropicToDoubaoPrompt 渲染的 toolList 同口径）。 */
export function chatToolsFingerprint(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return ''
  const toolList = tools.map((t) => ({
    name: t?.name,
    description: String(t?.description || '').slice(0, 2000),
    parameters: t?.input_schema || { type: 'object', properties: {} },
  }))
  return sha1(JSON.stringify(toolList))
}

/** 从会话状态提取纯数据快照（便于纯函数判定 + 单测）。 */
export function chatSnapshot(state) {
  return {
    reusable: !!state.reusable,
    accountKey: state.accountKey || '',
    toolsFp: state.toolsFp || '',
    sysHash: state.sysHash || '',
    modelId: state.modelId || '',
    effort: state.effort || '',
    seen: state.seen || [],
  }
}

/**
 * 诊断：这个已存会话为什么不能复用于当前请求。返回空字符串表示可以复用。
 * req: { accountKey, tools, system, messages, modelId, effort }
 */
export function chatReuseRejectReason(snap, req) {
  if (!snap) return 'no-snapshot'
  if (!snap.reusable) return 'not-reusable'
  if (String(snap.accountKey || '') !== String(req?.accountKey || '')) return 'account'
  if (snap.toolsFp !== chatToolsFingerprint(req?.tools)) return 'tools'
  if (snap.sysHash !== sysFingerprint(req?.system)) return 'sys'
  if (String(snap.modelId || '') !== String(req?.modelId || '')) return 'model'
  if (String(snap.effort || '') !== String(req?.effort || '')) return 'effort'
  const messages = Array.isArray(req?.messages) ? req.messages : []
  if (snap.seen.length === 0) return 'no-seen'
  if (messages.length <= snap.seen.length) return 'no-new-messages'
  // 尾部 role=system 的提醒（如 <total_tokens> 计数）跳过再判结尾，但它仍要随增量发过去
  let tail = messages.length - 1
  while (tail >= 0 && messages[tail] && messages[tail].role === 'system') tail--
  if (tail < snap.seen.length) return 'tail-system-only'
  const last = messages[tail]
  if (!last || last.role !== 'user') return 'tail-not-user'
  const hashes = hashMessages(messages)
  for (let i = 0; i < snap.seen.length; i++) {
    if (hashes[i] !== snap.seen[i]) return `prefix-mismatch@${i}`
  }
  if (!renderChatDelta(messages, snap.seen.length).trim()) return 'empty-delta'
  return ''
}

/**
 * 命中可复用会话时返回增量文本，否则 null。
 * @returns {string|null}
 */
export function chatDeltaFor(snap, req) {
  if (chatReuseRejectReason(snap, req) !== '') return null
  return renderChatDelta(req.messages, snap.seen.length)
}

/** 冷开新会话时建立状态（conversationId/sectionId/messageIndex 由首轮成功后的 nextChatConversation 填）。 */
export function newChatConversation({ id, accountKey, tools, system, modelId, effort, localConversationId, messages, now }) {
  return {
    id: String(id || ''),
    reusable: true,
    accountKey: String(accountKey || ''),
    toolsFp: chatToolsFingerprint(tools),
    sysHash: sysFingerprint(system),
    modelId: String(modelId || ''),
    effort: String(effort || ''),
    localConversationId: String(localConversationId || ''),
    conversationId: '',
    sectionId: '',
    messageIndex: 0,
    seen: hashMessages(messages || []),
    lastUsedAt: typeof now === 'number' ? now : Date.now(),
  }
}

/** 一轮成功后的状态更新（纯函数，返回新对象）：刷新 seen 与来自 SSE 的会话元数据。 */
export function nextChatConversation(prev, { info, messages, now }) {
  const idx = Number(info?.messageIndex)
  const messageIndex = Number.isFinite(idx) && idx > 0
    ? Math.max(idx, Number(prev?.messageIndex) || 0)
    : (Number(prev?.messageIndex) || 0)
  return {
    ...prev,
    reusable: true,
    seen: hashMessages(messages || []),
    conversationId: String(info?.conversationId || prev?.conversationId || ''),
    sectionId: String(info?.sectionId || prev?.sectionId || ''),
    messageIndex,
    lastUsedAt: typeof now === 'number' ? now : Date.now(),
  }
}

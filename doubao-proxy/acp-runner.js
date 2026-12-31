/**
 * 豆包 ACP（Agent Client Protocol）通道：让豆包 CLI 的 Task 会话真正调用本机工具。
 *
 * 流程（与 dsh-connect-doubao-cli 的 acp-native-runner 同构，但对接 Anthropic Messages）：
 *   1. 客户端发来 /v1/messages 请求（带 tools）→ 我们开一条 `doubao acp serve` 会话；
 *   2. session/new 注入一个 stdio MCP server（mcp-stdio-server.js），它通过本地命名管道
 *      连回本进程的 tool-bridge，把请求里声明的工具暴露给豆包；
 *   3. 豆包在 Task 会话里发起 MCP tools/call → tool-bridge 挂起该调用，向调用方抛一个
 *      Anthropic tool_use 块并**结束本轮**（把调用交回 Claude Code 执行）；
 *   4. Claude Code 执行完工具，带着 tool_result 回来 → 我们按 toolCallId 找回那条还活着的
 *      ACP 会话，把结果作为 MCP 响应回填，豆包继续推理，直到给出最终答复或下一个工具调用。
 *
 * 会话跨请求存活：一条会话（也就是一个豆包 Task 会话）在模型发起工具调用后转入「挂起」，
 * 等待客户端回传结果；超过闲置时间（IDLE_CLOSE_MS）或进程退出才回收。
 *
 * 注意：ACP 会话消耗豆包账号积分（Task 模式），与网页聊天的 Chat 模式不同。
 *
 * @module credit-hub/doubao-proxy/acp-runner
 */

import { randomUUID, createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { openAcpSession, normalizeStopReason } from './acp-client.js'
import { createToolBridge, buildMcpServerEnv } from './tool-bridge.js'
import { isTooLong } from '../lib/upstream-errors.mjs'
import { renderMessageText, systemTextOf } from './messages-format.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const MCP_SERVER_SCRIPT = join(__dirname, 'mcp-stdio-server.js')

/** 同一轮模型可能发出多个并行工具调用：最后一个调用到达后再等一小段时间收齐。 */
const TOOL_CALL_SETTLE_MS = 120
/** 会话闲置多久后自动回收（毫秒）。 */
const IDLE_CLOSE_MS = 10 * 60 * 1000
/** 给完最终回答后仍保活、等待同对话下一轮复用的会话上限（每个会话是一个 doubao.exe 子进程）。 */
export const MAX_IDLE_SESSIONS = 8
/** 注入 MCP 的工具名统一前缀：避开豆包内置 Bash/Read/Grep 等同名工具。 */
export const TOOL_PREFIX = 'dsh_'
/**
 * 注入 MCP 时每个工具 description 的字符上限。
 *
 * Claude Code 带来的工具描述（几十个内置 + MCP 工具的长文案）实测让 toolsJson 膨胀到
 * ~188k 字符，吃掉 262k 字符预算的 72%，对话历史只剩 ~57k 一路被截断；带 MCP 注入的
 * 单轮推理也因此从 10s 拖到 23-30s。description 截到短句即可调用（参数含义由
 * input_schema 的 property 名/类型表达），于是统一截断。
 */
export const MAX_TOOL_DESCRIPTION_CHARS = 320
/**
 * 走 MCP 原生注入的核心工具（保留完整 JSON Schema，模型高频调用、参数复杂）。
 *
 * 其余工具（几十个 MCP/插件工具、长描述）不再逐个注入 MCP——全量注入时 toolsJson
 * 实测吃掉 ~188k 字符，把 262k 的字符预算挤到只剩 ~57k 给历史，每轮都要疯狂截断，
 * 还把单轮推理从 10s 拖到 23-30s。改为：核心工具走 MCP，其余降级为 guide 里的一行清单
 * （只给名字 + 一句描述），模型需要时仍可调用（tool-bridge 按全量放行，不设白名单）。
 */
export const CORE_MCP_TOOLS = Object.freeze([
  'Bash', 'Read', 'Write', 'Edit', 'MultiEdit', 'Grep', 'Glob', 'LS', 'Task',
  'TodoWrite', 'NotebookEdit', 'WebFetch', 'WebSearch',
])

/** 大小写不敏感的核心工具名集合：兼容 Claude Code（大驼峰）与 OpenCode/Codex 等（小写/下划线）。 */
const CORE_MCP_TOOL_NAMES_LOWER = new Set([
  ...CORE_MCP_TOOLS.map((n) => n.toLowerCase()),
  'list', 'apply_patch', 'patch', 'todoread', 'question', 'skill', 'lsp', 'codesearch',
  'shell', 'exec_command', 'read_file', 'write_file', 'edit_file', 'list_dir', 'search_files', 'find_files',
])
/** 当客户端工具名完全不在核心名单里时，最多兜底注入的工具数（避免 tool_count=0）。 */
const MAX_FALLBACK_MCP_TOOLS = 16

const sha1 = (text) => createHash('sha1').update(String(text)).digest('hex')

/**
 * ACP 会话复用（across turns）：
 *
 * 一次新会话（doubao acp serve 子进程）冷启动要付 ~6-9s 的初始化成本（连接器/沙箱/技能加载），
 * 而同一条存活会话里再发一轮 session/prompt 只要 ~1.5-2s。所以「最终回答」后不再立刻关会话：
 * 保留为可复用空闲会话，下一轮同对话请求只发送增量消息（助手回复 CLI 侧已有，跳过）。
 */

/** 每条消息的规范哈希（按发送文本算，避开 cache_control 之类会随轮次移动的字段）。 */
export function hashMessages(messages) {
  return (Array.isArray(messages) ? messages : []).map((m) => sha1(renderMessageText(m)))
}

/**
 * tools 指纹：按「真正注入 MCP 桥接的工具集」（toBridgeTools 过滤+裁剪后的结果）算。
 * 原始 tools 列表里非核心工具（几十个 MCP 插件工具）的增删不改变桥接 schema，
 * 不能因此拒绝复用空闲会话（此前用原始列表算，tools 变更直接打断复用）。
 */
export function toolsFingerprint(tools) {
  return sha1(JSON.stringify(toBridgeTools(tools)))
}

/**
 * system 里随轮次/工作区变化、但不应影响会话复用的片段。
 *
 * Claude Code 每轮都会往 system 里塞动态内容（<env> 里的今日日期、cwd、git 状态/快照、
 * 带时间的快照段落等）。若整段做哈希，sysFingerprint 每轮必变，空闲会话复用永远命中不了，
 * 每轮都要重付 ACP 冷启动（~6-9s）。这里只剥掉已知的易变片段，稳定指令文本仍参与指纹。
 */
const VOLATILE_SYSTEM_RULES = [
  /<env>[\s\S]*?<\/env>/gi,
  /<(?:git_status|git_diff|snapshot|working_directory)>[\s\S]*?<\/(?:git_status|git_diff|snapshot|working_directory)>/gi,
  // 形如 "Today's date: 2026-12-30" / "- Working directory: D:\project\edu" 的单行元信息
  /^[ \t]*(?:[-*][ \t]*)?(?:Today'?s date|Current date|Current time|Working directory|cwd|Is directory a git repo|Current branch|Git (?:status|branch|user)|Recent commits)[ \t]*[:：][^\n]*$/gim,
  // 任意 ISO 日期/时间戳（2026-12-30、2026-12-30T08:00:00Z 之类）
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/g,
];

const GIT_STATUS_MARKER = 'gitStatus: This is the git status at the start of the conversation.';

/** 剥掉 system 中易变片段后的稳定文本；只剩空白变化时归一到同一指纹。 */
export function stableSystemText(system) {
  let text = systemTextOf({ system });
  // Claude Code 直接在 system 末尾追加纯文本 gitStatus 快照（工作区 M/?? 状态与 Recent commits），
  // 文件一改这段就变，必须从标记处起整段剥掉（不是 XML 标签，靠上面的行规则剥不干净）。
  const gitAt = text.indexOf(GIT_STATUS_MARKER);
  if (gitAt !== -1) text = text.slice(0, gitAt);
  // <total_tokens>N tokens left</total_tokens> 计数每轮可能变化，只保留标签骨架。
  text = text.replace(/<total_tokens>[^<]*<\/total_tokens>/g, '<total_tokens></total_tokens>');
  for (const rule of VOLATILE_SYSTEM_RULES) text = text.replace(rule, '');
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

/** system 提示词指纹（字符串或 text 块数组都按文本算；只看稳定部分，忽略日期/cwd/git 状态等动态内容）。 */
export function sysFingerprint(system) {
  return sha1(stableSystemText(system))
}

/** 把新请求里「会话还没见过」的部分渲染成增量提示词；assistant 发言是 CLI 自己的输出，跳过。 */
export function renderDeltaPrompt(messages, seenCount) {
  const parts = []
  for (const msg of (Array.isArray(messages) ? messages : []).slice(seenCount)) {
    if (!msg || typeof msg !== 'object' || msg.role === 'assistant') continue
    const text = renderMessageText(msg)
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

/** 从运行中的会话提取出纯数据快照（便于纯函数判定 + 单测）。 */
export function idleSessionSnapshot(state) {
  return {
    closed: !!state.closed,
    dead: !!state.dead,
    reusable: !!state.reusable,
    pendingCount: state.pending ? state.pending.size : 0,
    turnOpen: !(state.turn === null || state.turn === undefined || state.turn.settled),
    accountKey: state.accountKey || '',
    toolsFp: state.toolsFp || '',
    model: state.model || '',
    effort: state.effort || '',
    sysHash: state.sysHash || '',
    seen: state.seen || [],
  }
}

/**
 * 诊断：这个空闲会话为什么不能被当前请求复用。返回空字符串表示可以复用（#B）。
 * 把原先散落在 idleDeltaFor 里的一串 null return 拆出来，命中失败时能报出具体卡在哪个条件，
 * 避免「复用好像永远不命中、却不知道是哪一条」的黑箱。
 */
export function idleDeltaRejectReason(snap, task) {
  if (!snap) return 'no-snapshot'
  if (snap.closed) return 'closed'
  if (snap.dead) return 'dead'
  if (!snap.reusable) return 'not-reusable'
  if (snap.pendingCount > 0) return 'pending'
  if (snap.turnOpen) return 'turn-open'
  // ''（resuming 路径不指定账号，走默认 profile 环境）与 'default' 是同一个账号，不能当不一致拒绝。
  const acctOf = (k) => (k || 'default')
  if (acctOf(snap.accountKey) !== acctOf(task.accountKey)) return 'account'
  if (snap.toolsFp !== toolsFingerprint(task.tools)) return 'tools'
  if (snap.sysHash !== sysFingerprint(task.system)) return 'sys'
  const messages = Array.isArray(task.messages) ? task.messages : []
  if (snap.seen.length === 0) return 'no-seen'
  if (messages.length <= snap.seen.length) return 'no-new-messages'
  // Claude Code 会在 messages 末尾追加 role="system" 的提示（如 <total_tokens> 计数）：
  // 判断「本轮是不是新的 user 消息收尾」时要跳过尾部 system 消息，但它本身仍要随增量发过去。
  let tail = messages.length - 1
  while (tail >= 0 && messages[tail] && messages[tail].role === 'system') tail--
  if (tail < snap.seen.length) return 'tail-system-only'
  const last = messages[tail]
  if (!last || last.role !== 'user') return 'tail-not-user'
  for (let i = 0; i < snap.seen.length; i++) {
    if (sha1(renderMessageText(messages[i])) !== snap.seen[i]) return `prefix-mismatch@${i}`
  }
  if (!renderDeltaPrompt(messages, snap.seen.length).trim()) return 'empty-delta'
  return ''
}

/**
 * 请求能否在某个空闲会话上走增量：账号 / 工具集 / 系统提示词一致，
 * 且 messages 是会话已见过消息的严格前缀延伸（结尾是 user 消息、增量文本非空）。
 * model / effort 不同不再拒绝：复用前会先在同会话上 set_model / set_config_option 切换。
 * @returns {string|null} 增量提示词文本；不能复用时 null
 */
export function idleDeltaFor(snap, task) {
  if (idleDeltaRejectReason(snap, task) !== '') return null
  return renderDeltaPrompt(task.messages, snap.seen.length)
}

/** 把 Anthropic 的消息列表压平为 ACP 的一整段提示词（与直连模式保持同构）。 */
function flattenAnthropicMessages(payload) {
  const parts = []
  if (payload.system) {
    if (typeof payload.system === 'string') parts.push(`[系统]\n${payload.system}`)
    else if (Array.isArray(payload.system)) parts.push(`[系统]\n${payload.system.map((b) => b.text || '').join('\n')}`)
  }
  for (const msg of payload.messages || []) {
    const content = msg.content
    if (typeof content === 'string') {
      parts.push(`[${msg.role === 'assistant' ? '助手' : '用户'}]\n${content}`)
      continue
    }
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      switch (block.type) {
        case 'text':
          parts.push(`[${msg.role === 'assistant' ? '助手' : '用户'}]\n${block.text || ''}`)
          break
        case 'tool_use':
          parts.push(`[助手] 调用工具 ${block.name} ${JSON.stringify(block.input || {})}`)
          break
        case 'tool_result': {
          let t = block.content
          if (Array.isArray(t)) t = t.map((x) => x.text || '').join('\n')
          parts.push(`[工具结果]\n${typeof t === 'string' ? t : JSON.stringify(t)}`)
          break
        }
        default:
          break
      }
    }
  }
  return parts.join('\n\n')
}

function mapEffort(effort) {
  const v = String(effort || '').toLowerCase()
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(v)) return v
  return ''
}

/**
 * 创建 ACP 运行器。
 *
 * deps:
 *   - getConfig(): { cliPath?, workspace?, permissionMode?, timeoutSeconds? }
 *   - log?: { warn?, info? }
 */
export function createAcpRunner({ getConfig, log = {} } = {}) {
  const warn = typeof log.warn === 'function' ? log.warn.bind(log) : () => {}

  /** @type {Set<any>} */
  const sessions = new Set()

  function closeSession(state, reason = 'closed') {
    if (state.closed) return
    state.closed = true
    state.reusable = false
    sessions.delete(state)
    if (state.idleTimer) {
      clearTimeout(state.idleTimer)
      state.idleTimer = undefined
    }
    const turn = state.turn
    if (turn !== null && !turn.settled) {
      clearTimeout(turn.toolCallTimer)
      turn.settled = true
      turn.resolve({ type: 'error', message: `豆包 Task 会话已关闭（${reason}）` })
    }
    for (const [id, entry] of state.pending) {
      state.pending.delete(id)
      entry.resolve({ content: [{ type: 'text', text: 'Error: 豆包 Task 会话已关闭' }], isError: true })
    }
    try { state.session?.close() } catch { /* 已关闭 */ }
    try { state.bridge?.close() } catch { /* 已关闭 */ }
  }

  function touchIdle(state) {
    if (state.closed) return
    if (state.idleTimer) clearTimeout(state.idleTimer)
    state.idleTimer = setTimeout(() => closeSession(state, 'idle'), IDLE_CLOSE_MS)
    state.idleTimer.unref?.()
  }

  function settleTurn(state, outcome) {
    const turn = state.turn
    if (turn === null || turn.settled) return
    clearTimeout(turn.toolCallTimer)
    turn.settled = true
    // 把本轮使用的账号键带回给上层（多账号失败冷却/换号用）
    if (outcome && typeof outcome === 'object' && !outcome.accountKey && turn.accountKey) outcome.accountKey = turn.accountKey
    turn.resolve(outcome)
  }

  function beginTurn(state, task) {
    let resolveTurn
    const promise = new Promise((resolve) => { resolveTurn = resolve })
    state.turn = { settled: false, resolve: resolveTurn, task, text: '', thought: '', toolCallTimer: undefined, toolCalls: [], accountKey: task?.accountKey || '' }
    state.reusable = false
    state.lastUsed = Date.now()
    touchIdle(state)
    return promise
  }

  /** 从 Claude Code 传来的 messages 中提取 tool_result（按 tool_use_id 匹配挂起的调用）。 */
  function collectPendingResults(state, messages) {
    const results = new Map()
    if (!Array.isArray(messages)) return results
    for (const message of messages) {
      if (message === null || typeof message !== 'object') continue
      const content = message.content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        if (block === null || typeof block !== 'object' || block.type !== 'tool_result') continue
        const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
        if (id === '' || !state.pending.has(id) || results.has(id)) continue
        let text = block.content
        if (Array.isArray(text)) text = text.map((x) => (x && typeof x.text === 'string' ? x.text : '')).join('\n')
        results.set(id, {
          content: [{ type: 'text', text: typeof text === 'string' ? text : JSON.stringify(text) }],
          isError: block.is_error === true,
        })
      }
    }
    return results
  }

  function findResumableSession(messages) {
    for (const state of sessions) {
      if (state.dead || state.closed || state.pending.size === 0) continue
      const results = collectPendingResults(state, messages)
      if (results.size > 0) return { state, results }
    }
    return undefined
  }

  function findCliCommand(config) {
    if (config.cliPath) return config.cliPath
    if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
      const bundled = join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
      if (existsSync(bundled)) return bundled
    }
    return 'doubao'
  }

  /** 一轮新会话：起 ACP + 注入 MCP 工具 + prompt，等到第一次工具调用或最终回答。 */
  async function startSessionAndPrompt(state, task) {
    const config = getConfig() || {}
    const cwd = resolveAcpWorkspace(config.workspace, process.cwd())
    if (config.workspace && cwd !== config.workspace) {
      warn(`ACP 工作目录不存在（${config.workspace}），已回退到 ${cwd}`)
    }
    const bridgeTools = toBridgeTools(task.tools)

    let bridge
    let mcpServers = []
    try {
      bridge = await createToolBridge({
        tools: bridgeTools,
        whitelist: [],
        execute: createBridgeExecutor(state),
        log,
      })
      mcpServers = [{
        name: 'dsh-tools',
        command: process.execPath,
        args: [MCP_SERVER_SCRIPT],
        env: buildMcpServerEnv(bridge.socketPath),
      }]
    } catch (error) {
      warn(`建立工具桥接失败：${error instanceof Error ? error.message : String(error)}`)
    }
    if (state.closed) {
      try { bridge?.close() } catch { /* 已关闭 */ }
      return
    }
    state.bridge = bridge
    if (mcpServers.length === 0) {
      settleTurn(state, { type: 'error', message: '工具桥接不可用，无法注入 MCP 工具', localError: true })
      closeSession(state, 'bridge_unavailable')
      return
    }

    let session
    let sessionStarted = false
    try {
      if (task.signal?.aborted) {
        settleTurn(state, { type: 'error', message: '客户端已断开连接', localError: true })
        closeSession(state, 'client_aborted')
        return
      }
      const onAbort = () => {
        if (state.closed || state.turn?.settled) return
        settleTurn(state, { type: 'error', message: '客户端已断开连接', localError: true })
        closeSession(state, 'client_aborted')
      }
      task.signal?.addEventListener?.('abort', onAbort, { once: true })
      session = await openAcpSession({
        command: findCliCommand(config),
        cwd,
        mcpServers,
        permissionMode: config.permissionMode || 'bypass_permissions',
        model: task.model || '',
        effort: mapEffort(task.effort),
        timeoutMs: (Number(config.timeoutSeconds) || 600) * 1000,
        signal: task.signal,
        onActivity: (activity) => handleAcpActivity(state, activity),
        onPermissionRequest: () => true,
        env: task.env,
        log,
      })
      if (state.closed) {
        try { session.close() } catch { /* 已关闭 */ }
        return
      }
      state.session = session
      // 豆包 CLI 守护进程冷启动时可能尚未拉取完 permissionOptions，首次 session/new 会短暂报
      // ACP -32602「所选权限模式不可用」；退避重试两次即可等守护进程就绪，避免误判账号故障。
      for (let attempt = 1; ; attempt++) {
        try {
          await session.start()
          sessionStarted = true
          break
        } catch (startErr) {
          if (attempt >= 3 || state.closed || task.signal?.aborted || !isTransientPermissionUnavailable(startErr)) {
            throw startErr
          }
          warn(`ACP session/new 冷启动权限模式暂不可用（第 ${attempt} 次），2s 后重试`)
          await new Promise((r) => setTimeout(r, 2000))
        }
      }
      if (state.closed) {
        try { session.close() } catch { /* 已关闭 */ }
        return
      }
      touchIdle(state)
      // 工具通过 MCP 注入（mcp__acp_<hash>__dsh_*），必须告诉模型这条约定，否则它会退回内置 Bash
      const guide = task.guide || ''
      drivePrompt(state, guide ? `${task.prompt}${guide}` : task.prompt)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`ACP 调用失败：${message}`)
      if (state.closed) return
      state.dead = true
      settleTurn(state, { type: 'error', message, localError: !sessionStarted })
      closeSession(state, 'error')
      try { session?.close() } catch { /* 已关闭 */ }
    }
  }

  /**
   * 在已建立的会话上发一轮 session/prompt，并把结果落到当前 turn。
   * 成功（final）后不关会话：标成可复用的空闲会话，同对话下一轮只发增量（省掉冷启动 ~6-9s）。
   */
  function drivePrompt(state, text) {
    Promise.resolve()
      .then(() => state.session.prompt(text))
      .then((result) => {
        if (state.closed) return
        const finish = normalizeStopReason(result)
        const ok = finish.kind !== 'aborted' && finish.kind !== 'error'
        if (ok) {
          settleTurn(state, { type: 'final', text: state.turn?.text ?? '', thought: state.turn?.thought ?? '' })
          markReusable(state)
        } else {
          settleTurn(state, { type: 'error', message: finish.message || 'ACP 调用被中止或拒绝' })
          closeSession(state, 'error')
        }
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        warn(`ACP 调用失败：${message}`)
        if (state.closed) return
        state.dead = true
        settleTurn(state, { type: 'error', message })
        closeSession(state, 'error')
      })
  }

  /** 标记为空闲可复用；空闲会话超过 MAX_IDLE_SESSIONS 时按最近使用时间回收最旧的。 */
  function markReusable(state) {
    if (state.closed || state.dead) return
    state.reusable = true
    state.lastUsed = Date.now()
    touchIdle(state)
    const idle = [...sessions].filter((s) => !s.closed && !s.dead && s.reusable && s.pending.size === 0 && (s.turn === null || s.turn === undefined || s.turn.settled))
    if (idle.length > MAX_IDLE_SESSIONS) {
      idle.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))
      for (const s of idle.slice(0, idle.length - MAX_IDLE_SESSIONS)) closeSession(s, 'idle_evict')
    }
  }

  /** 找一条可复用的空闲会话；返回 { state, deltaText } 或 undefined。 */
  function findReusableIdleSession(task) {
    const reasons = []
    for (const state of sessions) {
      const snap = idleSessionSnapshot(state)
      const deltaText = idleDeltaFor(snap, task)
      if (deltaText !== null) return { state, deltaText }
      if (snap.reusable && !snap.closed && !snap.dead) reasons.push(`${snap.seen.length}msgs:${idleDeltaRejectReason(snap, task)}`)
    }
    if (reasons.length > 0) warn(`未复用空闲会话（${reasons.join(' | ')}）`)
    return undefined
  }

  function handleAcpActivity(state, activity) {
    touchIdle(state)
    // 有活动就重置 session/prompt 的超时计时器（长工具链跨多轮，不能按最初发送时刻整轮超时）
    try { state.session?.touch?.() } catch { /* 已关闭 */ }
    const turn = state.turn
    if (state.closed || turn === null || turn.settled) return
    if (activity.kind === 'text') {
      turn.text += activity.text
      try { turn.task?.onText?.(activity.text) }
      catch { /* 回调异常不影响会话 */ }
    } else if (activity.kind === 'thought') {
      // 豆包 CLI 的 agent_thought_chunk（思考过程）：累积并转发给上层（转成 Anthropic thinking block）
      turn.thought += activity.text
      try { turn.task?.onThought?.(activity.text) }
      catch { /* 回调异常不影响会话 */ }
    } else if (activity.kind === 'tool-activity') {
      // ACP Task 通道不发 agent_thought_chunk（探针证实），但 CLI 会持续吐 tool_call / tool_call_update
      // 进度事件（如「执行PowerShell命令」）。转发为 thinking 文本，让客户端看得到「在动」。
      const title = String(activity.title || '').trim()
      if (!title) return
      const sig = `${title}|${activity.status || ''}`
      if (turn.lastProgressSig === sig) return
      turn.lastProgressSig = sig
      const line = `\n[Task] ${title}${activity.status === 'completed' ? ' ✓' : ''}\n`
      turn.thought += line
      try { turn.task?.onThought?.(line) } catch { /* 回调异常不影响会话 */ }
    }
  }

  /** MCP tools/call → 挂起并让调用方（Claude Code）执行工具。 */
  function createBridgeExecutor(state) {
    return function executeBridgeTool(name, args) {
      if (state.closed || state.dead) {
        return Promise.resolve({ content: [{ type: 'text', text: 'Error: Task 会话不可用' }], isError: true })
      }
      const id = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`
      return new Promise((resolve) => {
        const turn = state.turn
        if (turn === null || turn.settled) {
          resolve({ content: [{ type: 'text', text: 'Error: 当前没有活动回合' }], isError: true })
          return
        }
        state.pending.set(id, { id, name, resolve, args })
        try { state.session?.touch?.() } catch { /* 已关闭 */ }
        turn.toolCalls.push({ id, name: stripPrefix(name), input: args })
        if (turn.toolCallTimer) clearTimeout(turn.toolCallTimer)
        turn.toolCallTimer = setTimeout(() => {
          // 收齐本轮所有工具调用后结束本轮，把 tool_use 交回客户端
          settleTurn(state, { type: 'tool_use', text: turn.text, thought: turn.thought, calls: turn.toolCalls })
        }, TOOL_CALL_SETTLE_MS)
        touchIdle(state)
      })
    }
  }

  async function runOne(task) {
    if (!task.fresh) {
      const resumable = findResumableSession(task.messages || [])
      if (resumable !== undefined) {
        const { state, results } = resumable
        const promise = beginTurn(state, task)
        // 回填 tool_result 后豆包继续推理：重置 session/prompt 超时计时器
        try { state.session?.touch?.() } catch { /* 已关闭 */ }
        for (const [id, result] of results) {
          const entry = state.pending.get(id)
          if (entry === undefined) continue
          state.pending.delete(id)
          entry.resolve(result)
        }
        touchIdle(state)
        const outcome = await promise
        // 挂起会话的上下文已经撑爆（历史都在豆包那边，没法回改）：关掉它，用上层已截断的完整历史开新会话重试
        if (outcome && outcome.type === 'error' && isTooLong(String(outcome.message || ''))) {
          warn('挂起会话上下文超长，改用截断后的历史开新会话重试')
          closeSession(state, 'context_overflow')
          return await runOne({ ...task, fresh: true })
        }
        // 记录这条会话已经消费到的消息前缀：下一条（最终回答之后的）请求可据此走增量
        if (!state.closed) state.seen = hashMessages(task.messages || [])
        return outcome
      }

      const idle = findReusableIdleSession(task)
      if (idle !== undefined) return await runDeltaOnIdleSession(idle, task)
    }

    // 新轮次：用完整历史开一条新的 ACP 会话
    const turn = { settled: false, resolve: undefined, task, text: '', thought: '', toolCallTimer: undefined, toolCalls: [], accountKey: task?.accountKey || '' }
    const state = {
      session: undefined,
      bridge: undefined,
      pending: new Map(),
      turn,
      idleTimer: undefined,
      dead: false,
      closed: false,
      // 会话复用所需的身份信息
      reusable: false,
      lastUsed: Date.now(),
      accountKey: task?.accountKey || '',
      toolsFp: toolsFingerprint(task.tools),
      model: String(task.model || ''),
      effort: String(task.effort || ''),
      sysHash: sysFingerprint(task.system),
      seen: hashMessages(task.messages || []),
    }
    const promise = new Promise((resolve) => { turn.resolve = resolve })
    sessions.add(state)
    touchIdle(state)
    void startSessionAndPrompt(state, task).catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      warn(`ACP 启动失败：${message}`)
      if (state.closed) return
      state.dead = true
      settleTurn(state, { type: 'error', message })
      closeSession(state, 'error')
    })
    return await promise
  }

  /** 在空闲会话上只发增量提示词；失败（超长/会话失效等）则关掉它，回落为新会话整段重发。 */
  async function runDeltaOnIdleSession({ state, deltaText }, task) {
    const promise = beginTurn(state, task)
    state.seen = hashMessages(task.messages || [])
    // 模型 / 推理强度变了就在同会话上切换（session/set_model / set_config_option），
    // 不再因 model/effort 不同而整条复用作废——省掉 ~1.5-4.5s 冷启动。
    const wantModel = String(task.model || '')
    const wantEffort = String(task.effort || '')
    if (state.model !== wantModel) {
      try {
        await state.session?.setModel?.(wantModel)
        state.model = wantModel
      } catch (error) {
        warn(`复用前切模型失败（忽略，沿用原模型）：${String(error?.message || error).slice(0, 160)}`)
      }
    }
    if (state.effort !== wantEffort) {
      try {
        await state.session?.setEffort?.(wantEffort)
        state.effort = wantEffort
      } catch (error) {
        warn(`复用前切 effort 失败（忽略，沿用原档位）：${String(error?.message || error).slice(0, 160)}`)
      }
    }
    try { state.session?.touch?.() } catch { /* 已关闭 */ }
    touchIdle(state)
    warn(`复用空闲会话，只发增量 ${deltaText.length} 字符`)
    drivePrompt(state, deltaText)
    const outcome = await promise
    if (outcome && outcome.type === 'error') {
      warn(`空闲会话增量失败，改用完整历史开新会话重试：${String(outcome.message || '').slice(0, 200)}`)
      closeSession(state, 'delta_failed')
      return await runOne({ ...task, fresh: true })
    }
    return outcome
  }

  return {
    runTask: runOne,
    dispose: () => { for (const state of [...sessions]) closeSession(state, 'dispose') },
  }
}

/** 把一段可能很长的 description 截成短句（保留首句语义，去掉多余空白）。 */
export function clipDescription(text) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (s.length <= MAX_TOOL_DESCRIPTION_CHARS) return s
  return `${s.slice(0, MAX_TOOL_DESCRIPTION_CHARS - 1).trimEnd()}…`
}

function splitBridgeTools(allTools) {
  const valid = (Array.isArray(allTools) ? allTools : []).filter((t) => t && typeof t.name === 'string' && t.name !== '')
  let coreTools = valid.filter((t) => CORE_MCP_TOOL_NAMES_LOWER.has(t.name.toLowerCase()))
  let extraTools = valid.filter((t) => !CORE_MCP_TOOL_NAMES_LOWER.has(t.name.toLowerCase()))
  if (coreTools.length === 0 && valid.length > 0) {
    coreTools = valid.slice(0, MAX_FALLBACK_MCP_TOOLS)
    extraTools = valid.slice(MAX_FALLBACK_MCP_TOOLS)
  }
  return { valid, coreTools, extraTools }
}

/**
 * 把客户端的 tools 声明转成 MCP 工具描述（tool-bridge 要 { name, description, parameters }），
 * 工具名统一加 dsh_ 前缀。
 *
 * 只保留核心工具走 MCP 原生注入（大小写不敏感匹配，兼容 Claude Code 与 OpenCode 等客户端）；
 * 若一个核心名都没命中则兜底注入前 16 个工具，避免 MCP 注册 0 个工具。
 * 其余非核心工具降级为 buildToolGuide 里的文本清单，tool-bridge 侧不设白名单（whitelist: []）。
 */
export function toBridgeTools(tools) {
  const { coreTools } = splitBridgeTools(tools)
  return coreTools.map((t) => ({
    name: t.name.startsWith(TOOL_PREFIX) ? t.name : `${TOOL_PREFIX}${t.name}`,
    description: clipDescription(t.description),
    parameters: t.input_schema && typeof t.input_schema === 'object' ? t.input_schema : { type: 'object', properties: {} },
  }))
}

/** 剥掉 dsh_ 前缀，返回给客户端的 tool_use 用原始工具名（Bash/bash/Read/read/...）。 */
export function stripPrefix(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name
}

/** 告诉模型：核心工具是 MCP 注入的（走 mcp__acp_<hash>__dsh_<name>），其余工具只给清单。 */
export function buildToolGuide(allTools) {
  const { valid, coreTools, extraTools } = splitBridgeTools(allTools)
  if (valid.length === 0) return ''
  const lines = []
  lines.push('\n\n[本机工具注入说明]')
  if (coreTools.length > 0) {
    const prefixed = coreTools.map((t) => (t.name.startsWith(TOOL_PREFIX) ? t.name : `${TOOL_PREFIX}${t.name}`))
    const mappings = coreTools.map((t) => {
      const p = t.name.startsWith(TOOL_PREFIX) ? t.name : `${TOOL_PREFIX}${t.name}`
      return p === t.name ? p : `${t.name}→${p}`
    })
    lines.push(`本会话通过 MCP 服务器 dsh-tools 原生注入了 ${prefixed.length} 个核心工具：${prefixed.join('、')}（对应客户端工具名：${mappings.join('、')}）。`)
    lines.push(`它们在会话里的真实函数名形如 mcp__acp_<会话哈希>__${prefixed[0]}（前缀 dsh_ 保留，不要省略）；尖括号部分是占位符，禁止把带 * 或 < > 的名字原样调用。`)
    lines.push('当你需要执行命令、读写或搜索本机文件时：若当前工具列表里还看不到以 mcp__acp_ 开头的函数，必须先调用 tool_search 搜索 "dsh_" 加载上述 MCP 工具，然后再调用对应的 mcp__acp_<哈希>__dsh_* 函数。')
  }
  if (extraTools.length > 0) {
    // 非核心工具不注入 schema，只列名字 + 首句描述（省 token），模型按名字直接调用仍会路由到桥接。
    const listed = extraTools.map((t) => `${t.name}（${clipDescription(t.description).split(/[.。]/)[0] || '工具'}）`).join('；')
    lines.push(`此外还有 ${extraTools.length} 个本机工具（未注入 schema，如需用按同一种 mcp__acp_<会话哈希>__dsh_<name> 形式直接调用即可）：${listed}。`)
  }
  lines.push('严格禁止调用豆包内置的 Bash / PowerShell / 文件读写 / 联网搜索等内置工具，也不要用内置工具试错；本会话的一切本机操作必须且只能走上述 MCP 工具。')
  lines.push('不需要调用工具时正常回答即可。')
  return lines.join('\n')
}

/** 豆包 CLI 守护进程冷启动时短暂报的权限模式未就绪错误（可退避重试）。 */
export function isTransientPermissionUnavailable(error) {
  const msg = String(error?.message || error || '')
  return /所选权限模式不可用|permission mode is unavailable/i.test(msg)
}

/**
 * 解析 ACP 子进程的工作目录：优先用配置的目录（必须真实存在），
 * 否则回退到 fallback（默认当前工作目录），避免 Windows spawn 因 cwd 不存在报误导性 ENOENT。
 */
export function resolveAcpWorkspace(workspace, fallback = process.cwd()) {
  const candidate = typeof workspace === 'string' ? workspace.trim() : ''
  if (candidate !== '' && existsSync(candidate)) return candidate
  return fallback
}

export { flattenAnthropicMessages }

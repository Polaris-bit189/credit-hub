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
const TOOL_CALL_SETTLE_MS = 200
/** 会话闲置多久后自动回收（毫秒）。 */
const IDLE_CLOSE_MS = 10 * 60 * 1000
/** 给完最终回答后仍保活、等待同对话下一轮复用的会话上限（每个会话是一个 doubao.exe 子进程）。 */
export const MAX_IDLE_SESSIONS = 6
/** 注入 MCP 的工具名统一前缀：避开豆包内置 Bash/Read/Grep 等同名工具。 */
export const TOOL_PREFIX = 'dsh_'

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

/** tools 指纹：MCP 桥接按首轮 tools 建立，工具集变了就必须新开会话。 */
export function toolsFingerprint(tools) {
  return sha1(JSON.stringify((Array.isArray(tools) ? tools : [])
    .map((t) => [t?.name || '', t?.description || '', t?.input_schema || null])))
}

/** system 提示词指纹（字符串或 text 块数组都按文本算）。 */
export function sysFingerprint(system) {
  return sha1(systemTextOf({ system }))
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
 * 请求能否在某个空闲会话上走增量：账号 / 工具集 / 模型 / effort / 系统提示词一致，
 * 且 messages 是会话已见过消息的严格前缀延伸（结尾是 user 消息、增量文本非空）。
 * @returns {string|null} 增量提示词文本；不能复用时 null
 */
export function idleDeltaFor(snap, task) {
  if (!snap || snap.closed || snap.dead || !snap.reusable || snap.pendingCount > 0 || snap.turnOpen) return null
  if ((snap.accountKey || '') !== (task.accountKey || '')) return null
  if (snap.toolsFp !== toolsFingerprint(task.tools)) return null
  if (snap.sysHash !== sysFingerprint(task.system)) return null
  if (snap.model !== String(task.model || '')) return null
  if (snap.effort !== String(task.effort || '')) return null
  const messages = Array.isArray(task.messages) ? task.messages : []
  if (snap.seen.length === 0 || messages.length <= snap.seen.length) return null
  const last = messages[messages.length - 1]
  if (!last || last.role !== 'user') return null
  for (let i = 0; i < snap.seen.length; i++) {
    if (sha1(renderMessageText(messages[i])) !== snap.seen[i]) return null
  }
  const delta = renderDeltaPrompt(messages, snap.seen.length)
  return delta.trim() ? delta : null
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
    const cwd = config.workspace || process.cwd()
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
      settleTurn(state, { type: 'error', message: '工具桥接不可用，无法注入 MCP 工具' })
      closeSession(state, 'bridge_unavailable')
      return
    }

    let session
    try {
      session = await openAcpSession({
        command: findCliCommand(config),
        cwd,
        mcpServers,
        permissionMode: config.permissionMode || 'bypass_permissions',
        model: task.model || '',
        effort: mapEffort(task.effort),
        timeoutMs: (Number(config.timeoutSeconds) || 600) * 1000,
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
      await session.start()
      touchIdle(state)
      // 工具通过 MCP 注入（mcp__acp_<hash>__dsh_*），必须告诉模型这条约定，否则它会退回内置 Bash
      const guide = task.guide || ''
      drivePrompt(state, guide ? `${task.prompt}${guide}` : task.prompt)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      warn(`ACP 调用失败：${message}`)
      if (state.closed) return
      state.dead = true
      settleTurn(state, { type: 'error', message })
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
    for (const state of sessions) {
      const deltaText = idleDeltaFor(idleSessionSnapshot(state), task)
      if (deltaText !== null) return { state, deltaText }
    }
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

/** 把 Claude Code 的 tools 声明转成 MCP 工具描述（tool-bridge 要 { name, description, parameters }），工具名统一加 dsh_ 前缀。 */
export function toBridgeTools(tools) {
  if (!Array.isArray(tools)) return []
  return tools
    .filter((t) => t && typeof t.name === 'string' && t.name !== '')
    .map((t) => ({
      name: t.name.startsWith(TOOL_PREFIX) ? t.name : `${TOOL_PREFIX}${t.name}`,
      description: typeof t.description === 'string' ? t.description : '',
      parameters: t.input_schema && typeof t.input_schema === 'object' ? t.input_schema : { type: 'object', properties: {} },
    }))
}

/** 剥掉 dsh_ 前缀，返回给 Claude Code 的 tool_use 用原始工具名（Bash/Read/...）。 */
export function stripPrefix(name) {
  return typeof name === 'string' && name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name
}

/** 告诉模型：工具是 MCP 注入的，本机工具只能走 mcp__acp_<hash>__dsh_<name> 形式，禁止内置工具。 */
export function buildToolGuide(tools) {
  const names = (Array.isArray(tools) ? tools : [])
    .map((t) => (t && typeof t.name === 'string' ? t.name : ''))
    .filter(Boolean)
  if (names.length === 0) return ''
  const prefixed = names.map((n) => (n.startsWith(TOOL_PREFIX) ? n : `${TOOL_PREFIX}${n}`))
  return [
    '\n\n[本机工具注入说明]',
    `本会话通过 MCP 服务器 dsh-tools 注入了 ${prefixed.length} 个本机工具：${prefixed.join('、')}。`,
    `它们在会话里的真实函数名形如 mcp__acp_<会话哈希>__${prefixed[0]}（前缀 dsh_ 保留，不要省略）；尖括号部分是占位符，禁止把带 * 或 < > 的名字原样调用。`,
    '如果当前工具列表里能直接看到以 mcp__acp_ 开头的函数，直接调用它；若看不到，先用工具发现能力（tool_search 等）查找到再调用。',
    '禁止调用豆包内置的 Bash / PowerShell / 文件读写 / 联网搜索等内置工具，也不要用内置工具试错；本会话的本机操作必须且只能走上述 MCP 工具。',
    '不需要调用工具时正常回答即可。',
  ].join('\n')
}

export { flattenAnthropicMessages }

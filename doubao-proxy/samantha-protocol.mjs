/**
 * 豆包网页端 `/samantha/chat/completion` 协议的纯函数层（无 I/O）。
 *
 * 参考 wangchuxiaoji-oss/doubao2api 的 `client.py`：
 *   - `_security_params()`：网页端 query 参数（aid=582478、pkg_type=release_version 等）；
 *   - `chat_stream_samantha()`：sent_event 的文本消息形状（content_type=2001）；
 *   - `generate_image()`：文生图变体（content_type=2009 + skill_type=3）；
 *   - `_parse_samantha_sse_message()`：SSE 的 event_type/event_data 解析。
 *
 * 与现有 CLI 指纹的 `/chat/completion`（direct-api.js，aid=1072024）互不影响。
 */

import { randomUUID } from 'node:crypto'

/** 网页端 aid（CLI 用 1072024，网页端用 582478）。 */
export const SAMANTHA_AID = '582478'
/** 网页端 pkg_type（CLI 用 inhouse_version）。 */
export const SAMANTHA_PKG_TYPE = 'release_version'
/** 网页端版本参数（doubao2api `_security_params`）。 */
export const SAMANTHA_VERSION_CODE = '20800'
export const SAMANTHA_PC_VERSION = '2.1.7'
export const SAMANTHA_RUNTIME_VERSION = '3.5.4'
export const SAMANTHA_CHROMIUM_BUILD = '148.0.7816.0'

/** 消息 content_type：文本输入 / 图片输入 / 文本回复 / 思考 / 思考标题 / 建议 / 图片结果。 */
export const CONTENT_TYPE_TEXT = 2001
export const CONTENT_TYPE_IMAGE_INPUT = 2009
export const CONTENT_TYPE_IMAGE_RESULT = 2010
export const CONTENT_TYPE_THINK = 2008
export const CONTENT_TYPE_THINK_BLOCK = 10040
export const CONTENT_TYPE_SUGGEST = 2002

/** SSE event_type：2001=CMPL 消息块、2003=FIN 结束、2005=ERR 错误。 */
export const EVENT_TYPE_CMPL = 2001
export const EVENT_TYPE_FIN = 2003
export const EVENT_TYPE_ERR = 2005

/** 文生图 skill（SkillImageGen）。 */
export const IMAGE_GEN_SKILL = Object.freeze({
  skill_type: 3,
  skill_type_no_default: 3,
  skill_id: '3',
  skill_id_no_default: '3',
})

/** 文生图完成选项里追加的 `action_bar_skill_id`。 */
export const IMAGE_GEN_ACTION_BAR_SKILL_ID = 3

/** msToken 的假值：空串 / 纯空白 / 字面量 "null"、"undefined"（传了会触发限流 710022002）。 */
function isFakeToken(value) {
  if (typeof value !== 'string') return true
  const text = value.trim()
  return text === '' || text === 'null' || text === 'undefined'
}

/**
 * 构建 `/samantha/chat/completion` 的网页端 query 参数字符串。
 *
 * @param {{ deviceId?: string, webId?: string, fp?: string, webTabId?: string }} [device]
 * @param {{ msToken?: string }} [options] - msToken 只在真值时传入（空/假值会触发限流）。
 * @returns {string} URLSearchParams 序列化后的 query 字符串。
 */
export function buildSamanthaQuery(device = {}, { msToken } = {}) {
  const dev = device !== null && typeof device === 'object' ? device : {}
  const params = new URLSearchParams()
  const set = (key, value) => params.set(key, String(value))
  const deviceId = dev.deviceId === undefined || dev.deviceId === null ? '' : String(dev.deviceId)
  const webId = dev.webId === undefined || dev.webId === null ? '' : String(dev.webId)
  const fp = dev.fp === undefined || dev.fp === null ? '' : String(dev.fp)
  const webTabId = typeof dev.webTabId === 'string' && dev.webTabId.trim() !== '' ? dev.webTabId.trim() : randomUUID()

  set('aid', SAMANTHA_AID)
  set('real_aid', SAMANTHA_AID)
  if (deviceId !== '') {
    set('device_id', deviceId)
    set('tea_uuid', deviceId)
  }
  if (webId !== '') set('web_id', webId)
  set('device_platform', 'web')
  set('language', 'zh')
  set('region', 'CN')
  set('sys_region', 'CN')
  set('pkg_type', SAMANTHA_PKG_TYPE)
  set('version_code', SAMANTHA_VERSION_CODE)
  set('pc_version', SAMANTHA_PC_VERSION)
  set('chromium_version', SAMANTHA_CHROMIUM_BUILD)
  set('client_platform', 'pc_client')
  set('runtime', 'web')
  set('runtime_version', SAMANTHA_RUNTIME_VERSION)
  set('samantha_web', '1')
  set('use-olympus-account', '1')
  if (fp !== '') set('fp', fp)
  set('web_tab_id', webTabId)
  if (!isFakeToken(msToken)) set('msToken', msToken.trim())
  return params.toString()
}

/** 默认的 completion_option（与 doubao2api `chat_stream_samantha` 一致）。 */
function baseCompletionOption() {
  return {
    is_regen: false,
    with_suggest: true,
    need_create_conversation: true,
    launch_stage: 1,
    is_replace: false,
    is_delete: false,
    is_ai_playground: false,
    memory_type: 2,
    message_from: 0,
    use_deep_think: false,
    use_auto_cot: false,
    resend_for_regen: false,
    enable_commerce_credit: false,
  }
}

/**
 * 构建 `/samantha/chat/completion` 的 sent_event（文本消息，content_type=2001）。
 * 传了 `skill` 时透传到 message.skill，并派生 `completion_option.action_bar_skill_id`。
 *
 * @param {object} input
 * @param {string} input.text
 * @param {boolean} [input.deepThink]
 * @param {boolean} [input.autoCot]
 * @param {string} [input.localConversationId]
 * @param {string} [input.localMessageId]
 * @param {{ skill_type?: number, skill_type_no_default?: number, skill_id?: string, skill_id_no_default?: string }} [input.skill]
 */
export function buildSamanthaEvent({
  text = '',
  deepThink = false,
  autoCot = false,
  localConversationId = '',
  localMessageId = '',
  skill = undefined,
} = {}) {
  const message = {
    content: JSON.stringify({ text: String(text ?? '') }),
    content_type: CONTENT_TYPE_TEXT,
    attachments: [],
    references: [],
  }
  const completionOption = baseCompletionOption()
  if (skill !== null && typeof skill === 'object' && !Array.isArray(skill)) {
    message.skill = { ...skill }
    const actionId = Number(skill.skill_type ?? skill.skill_type_no_default)
    if (Number.isFinite(actionId)) completionOption.action_bar_skill_id = actionId
  }
  completionOption.use_deep_think = Boolean(deepThink)
  completionOption.use_auto_cot = Boolean(autoCot)
  return {
    messages: [message],
    completion_option: completionOption,
    evaluate_option: { web_ab_params: '' },
    local_conversation_id: typeof localConversationId === 'string' && localConversationId !== '' ? localConversationId : randomUUID(),
    local_message_id: typeof localMessageId === 'string' && localMessageId !== '' ? localMessageId : randomUUID(),
  }
}

/**
 * 构建文生图 sent_event：`content_type=2009`（SamanthaImageInput）+
 * `skill = SkillImageGen(skill_type=3)` + `completion_option.action_bar_skill_id = 3`。
 *
 * @param {object} input
 * @param {string} input.prompt
 * @param {string} [input.ratio] - 可选，如 "1:1" / "16:9"。
 * @param {string} [input.refImageKey] - 可选，参考图 key（附件 type=image，refer_types=overall）。
 * @param {string} [input.localConversationId]
 * @param {string} [input.localMessageId]
 * @param {boolean} [input.deepThink]
 * @param {boolean} [input.autoCot]
 */
export function buildImageGenEvent({
  prompt = '',
  ratio = '',
  refImageKey = '',
  localConversationId = '',
  localMessageId = '',
  deepThink = false,
  autoCot = false,
} = {}) {
  const content = { text: String(prompt ?? '') }
  if (typeof ratio === 'string' && ratio.trim() !== '') content.ratio = ratio.trim()
  const message = {
    content: JSON.stringify(content),
    content_type: CONTENT_TYPE_IMAGE_INPUT,
    attachments: [],
    references: [],
    skill: { ...IMAGE_GEN_SKILL },
  }
  if (typeof refImageKey === 'string' && refImageKey.trim() !== '') {
    message.attachments = [{ type: 'image', key: refImageKey.trim(), extra: { refer_types: 'overall' } }]
  }
  const completionOption = baseCompletionOption()
  completionOption.use_deep_think = Boolean(deepThink)
  completionOption.use_auto_cot = Boolean(autoCot)
  completionOption.action_bar_skill_id = IMAGE_GEN_ACTION_BAR_SKILL_ID
  return {
    messages: [message],
    completion_option: completionOption,
    evaluate_option: { web_ab_params: '' },
    local_conversation_id: typeof localConversationId === 'string' && localConversationId !== '' ? localConversationId : randomUUID(),
    local_message_id: typeof localMessageId === 'string' && localMessageId !== '' ? localMessageId : randomUUID(),
  }
}

/** 安全 JSON.parse：失败返回 undefined。 */
function safeJsonParse(value) {
  if (typeof value !== 'string') return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

/** 把可能是 JSON 字符串的值解析成对象。 */
function asObject(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  const parsed = safeJsonParse(value)
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
}

/** 从单个 SSE 文本块里取 event 名与 data 文本（兼容 `data:` 前缀与纯 JSON）。 */
function extractSseFields(raw) {
  const text = String(raw ?? '')
  let event = ''
  const dataLines = []
  let sawField = false
  for (const line of text.split(/\r?\n/)) {
    if (line === '' || line.startsWith(':')) continue
    if (line.startsWith('event:')) {
      sawField = true
      event = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      sawField = true
      dataLines.push(line.slice(5).replace(/^\s/, ''))
    }
  }
  if (sawField && dataLines.length > 0) return { event, data: dataLines.join('\n'), structured: true }
  // 没有 SSE 字段（或只有 event 没有 data）：当作纯 JSON 负载或流末尾残留
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === '[DONE]') return { event, data: '', structured: false }
  return { event, data: trimmed, structured: false }
}

/** 构造解析结果的默认骨架。 */
function emptyParsed(overrides = {}) {
  return {
    ok: false,
    event: 'message',
    eventType: 0,
    isCmpl: false,
    isFin: false,
    isError: false,
    messageId: '',
    replyId: '',
    contentType: 0,
    text: '',
    think: '',
    suggestions: [],
    images: [],
    status: 0,
    chunkSeq: -1,
    error: null,
    raw: null,
    ...overrides,
  }
}

/** 从文生图 content（content_type=2010）里提取图片对象。 */
function extractImages(content) {
  const list = Array.isArray(content?.data) ? content.data : []
  const images = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const ori = item.image_ori !== null && typeof item.image_ori === 'object' ? item.image_ori : {}
    const raw = item.image_raw !== null && typeof item.image_raw === 'object' ? item.image_raw : {}
    const thumb = item.image_thumb !== null && typeof item.image_thumb === 'object' ? item.image_thumb : {}
    const oriUrl = typeof ori.url === 'string' ? ori.url : ''
    const rawUrl = typeof raw.url === 'string' ? raw.url : ''
    const thumbUrl = typeof thumb.url === 'string' ? thumb.url : ''
    const width = Number(ori.width || thumb.width || 0)
    const height = Number(ori.height || thumb.height || 0)
    images.push({
      key: typeof item.key === 'string' ? item.key : '',
      url: oriUrl || rawUrl || thumbUrl,
      thumbUrl,
      oriUrl,
      rawUrl,
      width: Number.isFinite(width) ? width : 0,
      height: Number.isFinite(height) ? height : 0,
      format: typeof ori.format === 'string' && ori.format !== '' ? ori.format : (typeof thumb.format === 'string' ? thumb.format : ''),
    })
  }
  return images
}

/**
 * 解析一个 `/samantha/chat/completion` 的 SSE 文本块（纯函数）。
 *
 * 支持的输入：
 *   - 标准 SSE 块（`event: message` + `data: {...}`，以空行或块尾结束）；
 *   - `gateway-error` 事件（`{ code, message }`）；
 *   - 无 `data:` 前缀的纯 JSON 负载。
 *
 * 返回对象始终包含 `ok / event / eventType / isCmpl / isFin / isError / messageId / replyId /
 * contentType / text / think / suggestions / images / status / chunkSeq / error / raw`。
 *
 * @param {string} raw
 */
export function parseSamanthaSseChunk(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return emptyParsed()
  const fields = extractSseFields(raw)
  if (fields.data === '') return emptyParsed({ event: fields.event || 'message' })
  const payload = safeJsonParse(fields.data)
  if (payload === undefined || payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    return emptyParsed({ event: fields.event || 'message' })
  }
  const eventName = fields.event || 'message'

  // 网关级错误事件：{ code, message }，没有 event_type
  if (eventName === 'gateway-error') {
    return emptyParsed({
      ok: true,
      event: eventName,
      isError: true,
      error: { code: String(payload.code ?? ''), message: String(payload.message ?? fields.data) },
      raw: payload,
    })
  }

  const eventType = Number(payload.event_type ?? 0)
  if (eventType === EVENT_TYPE_ERR) {
    const detail = payload.event_data
    const message = typeof detail === 'string' ? detail : JSON.stringify(detail ?? '')
    return emptyParsed({
      ok: true,
      event: eventName,
      eventType: EVENT_TYPE_ERR,
      isError: true,
      error: { code: String(payload.code ?? ''), message: message || 'ERR event' },
      raw: payload,
    })
  }

  const eventData = asObject(payload.event_data)
  const msg = asObject(eventData.message)
  const contentType = Number(msg.content_type ?? 0)
  const content = asObject(msg.content)

  let text = ''
  let think = ''
  let suggestions = []
  let images = []
  if (contentType === CONTENT_TYPE_THINK) {
    // 深度思考块：可能同时带思考与答案文本
    think = typeof content.think === 'string' ? content.think : ''
    text = typeof content.text === 'string' ? content.text : ''
  } else if (contentType === CONTENT_TYPE_THINK_BLOCK) {
    think = typeof content.think === 'string' ? content.think : ''
    if (think === '') {
      think = (typeof content.finish_title === 'string' && content.finish_title)
        || (typeof content.title === 'string' && content.title)
        || (typeof content.text === 'string' && content.text) || ''
    }
  } else if (contentType === CONTENT_TYPE_SUGGEST) {
    const suggest = content.suggest
    if (Array.isArray(suggest)) suggestions = suggest.filter(item => typeof item === 'string')
    else if (typeof suggest === 'string') suggestions = [suggest]
  } else if (contentType === CONTENT_TYPE_IMAGE_RESULT) {
    images = extractImages(content)
  } else if (contentType === CONTENT_TYPE_TEXT || contentType === EVENT_TYPE_FIN || contentType === 10000) {
    text = typeof content.text === 'string' ? content.text : ''
  } else {
    // 未识别 content_type：仍尝试取出 text
    text = typeof content.text === 'string' ? content.text : ''
  }

  return {
    ok: true,
    event: eventName,
    eventType,
    isCmpl: eventType === EVENT_TYPE_CMPL,
    isFin: eventType === EVENT_TYPE_FIN,
    isError: false,
    messageId: typeof msg.message_id === 'string' ? msg.message_id : '',
    replyId: typeof msg.reply_id === 'string' ? msg.reply_id : '',
    contentType,
    text,
    think,
    suggestions,
    images,
    status: Number(eventData.status ?? 0) || 0,
    chunkSeq: msg.chunk_seq === undefined ? -1 : (Number(msg.chunk_seq) || 0),
    error: null,
    raw: payload,
  }
}

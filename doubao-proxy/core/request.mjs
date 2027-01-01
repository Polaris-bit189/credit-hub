/**
 * Anthropic Messages ↔ 豆包提示词/回复的纯函数转换（从 server.mjs 抽出，逻辑不变）。
 */
import crypto from 'node:crypto';

/**
 * 豆包上游（网页直连 / ACP）的输入上限。
 *
 * 实测（2026-12-29，对本机 8791 打探针）：上限按「字符」计，约 262144 字符。
 * 纯中文 25 万字符能过、26.2 万过不去；中英混排 25 万能过、28 万过不去——
 * 两种内容密度差 3.5 倍却在同一个字符数上翻车，说明是按字符卡而不是按 token 卡。
 * 上游不报具体数字，只回 ACP -32603 / error code 613020001。
 */
export const DOUBAO_INPUT_CHAR_LIMIT = 262144;

/** 豆包 CLI 自身的 system prompt 等我们控制不了的开销，预留出来别把预算吃满 */
export const DOUBAO_CLI_OVERHEAD_RESERVE = 16000;

/** ACP Task 模式的提示词：工具走 MCP 原生注入，不能再带 <dsh_tool_call> 标签协议 */
export function anthropicToAcpPrompt(payload) {
  return buildAcpPrompt(payload, { maxChars: Infinity }).prompt;
}

const roleLabel = (role) => (role === 'assistant' ? '助手' : role === 'system' ? '系统' : '用户');

/** 把一条 Anthropic 消息渲染成若干块；tool_use / tool_result 记下 id，裁剪时才能成对丢弃 */
function renderMessage(msg) {
  const content = msg?.content;
  const blocks = [];
  if (typeof content === 'string') {
    blocks.push({ text: `[${roleLabel(msg.role)}]\n${content}`, toolUseId: '', toolResultId: '' });
    return blocks;
  }
  if (!Array.isArray(content)) return blocks;
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    switch (block.type) {
      case 'text':
        blocks.push({ text: `[${roleLabel(msg.role)}]\n${block.text || ''}`, toolUseId: '', toolResultId: '' });
        break;
      case 'tool_use':
        blocks.push({ text: `[助手] 调用工具 ${block.name} ${JSON.stringify(block.input || {})}`, toolUseId: String(block.id || ''), toolResultId: '' });
        break;
      case 'tool_result': {
        let t = block.content;
        if (Array.isArray(t)) t = t.map((x) => x.text || '').join('\n');
        blocks.push({ text: `[工具结果]\n${typeof t === 'string' ? t : JSON.stringify(t)}`, toolUseId: '', toolResultId: String(block.tool_use_id || '') });
        break;
      }
      case 'image':
        blocks.push({ text: '[图片]', toolUseId: '', toolResultId: '', imageKey: imageFingerprint(block) });
        break;
      case 'thinking':
      case 'redacted_thinking': break;
      default: break;
    }
  }
  return blocks;
}

/** 一组块的字符数（块之间用两个换行分隔） */
function blocksCost(blocks) {
  let n = 0;
  for (const b of blocks) n += b.text.length;
  return n + 2 * Math.max(0, blocks.length - 1);
}

export function systemTextOf(payload) {
  const sys = payload?.system;
  if (typeof sys === 'string') return sys;
  if (Array.isArray(sys)) return sys.map((b) => (typeof b === 'string' ? b : b?.text || '')).join('\n');
  return '';
}

/** 单条消息发出去时的规范文本（不含 cache_control 等易变字段），用于会话复用时的前缀比对与增量渲染 */
export function renderMessageText(msg) {
  return renderMessage(msg).map((b) => b.text + (b.imageKey ? `\n[image:${b.imageKey}]` : '')).join('\n\n');
}

/**
 * 生成 ACP 提示词。
 *
 * maxChars 有限时按字符预算裁剪历史：从最旧的消息开始整条丢弃，保留 system 与最近的消息。
 * 被丢弃消息里的 tool_use，其对应的 tool_result 也一并丢掉（不给模型留孤儿结果）。
 * 若最后一条消息自己就超预算，则从它的尾部裁掉（保住开头——用户的问题通常在开头）。
 *
 * 返回 { prompt, truncated, droppedChars }：truncated=true 说明历史被裁过，
 * 调用方应当把这个事实告诉模型（提示词里已插入说明），也便于日志排查。
 */
export function buildAcpPrompt(payload, { maxChars = Infinity } = {}) {
  const sysRaw = systemTextOf(payload);
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  const rendered = msgs.map((m) => renderMessage(m));
  const SEP = 2;

  // [历史裁剪] 提示约占 70 字符；拼装时还会插入两个换行作分隔符。
  // 这里统一按「拼装后的最终长度」卡预算，宁可多裁一点也不能超。
  const NOTICE = '[历史裁剪]\n更早的对话因豆包上下文上限被裁剪（约 999999 字符），以下从较新的部分开始。';
  const noticeCost = NOTICE.length + SEP;

  // system 本身超预算（罕见）：直接裁 system 尾部
  let sysPart = sysRaw ? `[系统]\n${sysRaw}` : '';
  if (sysPart.length > maxChars) {
    sysPart = sysPart.slice(0, Math.max(0, maxChars));
  }

  // 从后往前挑要保留哪些消息（至少保留最后一条）
  let used = sysPart.length;
  let keepFrom = rendered.length;
  for (let i = rendered.length - 1; i >= 0; i--) {
    const add = (keepFrom < rendered.length ? SEP : 0) + blocksCost(rendered[i]);
    const cost = add + (used > sysPart.length ? 0 : noticeCost);
    if (used + cost > maxChars) {
      if (i === rendered.length - 1) { used += add; keepFrom = i; } // 最后一条先留下，后面再硬裁
      break;
    }
    used += add;
    keepFrom = i;
  }

  // 丢弃的消息里出现过的 tool_use → 对应的 tool_result 也要丢
  const droppedToolUseIds = new Set();
  for (let i = 0; i < keepFrom; i++) {
    for (const b of rendered[i]) if (b.toolUseId) droppedToolUseIds.add(b.toolUseId);
  }

  const kept = [];
  for (let i = keepFrom; i < rendered.length; i++) {
    const blocks = rendered[i]
      .filter((b) => !(b.toolResultId && droppedToolUseIds.has(b.toolResultId)))
      .map((b) => ({ ...b })); // 拷贝一份：后面硬裁会改 text，不能污染 rendered
    if (blocks.length) kept.push(blocks);
  }

  const totalAll = rendered.reduce((s, r) => s + blocksCost(r), 0);
  let totalKept = kept.reduce((s, r) => s + blocksCost(r), 0);
  const willTruncate = keepFrom > 0 || totalKept < totalAll;

  // 拼装后算实际长度，按超出量从最后一条消息尾部硬裁（保住开头——用户的问题通常在开头）
  const assemble = (keptBlocks, sys, notice) => {
    const parts = [];
    if (sys) parts.push(sys);
    if (notice) parts.push(notice);
    for (const blocks of keptBlocks) parts.push(blocks.map((b) => b.text).join('\n\n'));
    return parts.join('\n\n');
  };
  const noticeFor = (dropped) => `[历史裁剪]\n更早的对话因豆包上下文上限被裁剪（约 ${dropped} 字符），以下从较新的部分开始。`;

  let prompt = assemble(kept, sysPart, willTruncate ? noticeFor(Math.max(0, totalAll - totalKept)) : '');
  if (prompt.length > maxChars) {
    let overflow = prompt.length - maxChars;
    // 先裁最后一条消息里的块（从后往前）
    for (let mi = kept.length - 1; mi >= 0 && overflow > 0; mi--) {
      const blocks = kept[mi];
      for (let bi = blocks.length - 1; bi >= 0 && overflow > 0; bi--) {
        const b = blocks[bi];
        if (b.text.length <= overflow) { overflow -= b.text.length; b.text = ''; continue; }
        b.text = b.text.slice(0, b.text.length - overflow);
        overflow = 0;
      }
    }
    // 还超就裁 system 尾部
    if (overflow > 0 && sysPart.length > 0) {
      sysPart = sysPart.slice(0, Math.max(0, sysPart.length - overflow));
      overflow = 0;
    }
    totalKept = kept.reduce((s, r) => s + blocksCost(r), 0);
    const dropped = Math.max(0, totalAll - totalKept);
    prompt = assemble(kept, sysPart, noticeFor(dropped));
    // 最后兜底：保证硬上界
    if (prompt.length > maxChars) prompt = prompt.slice(0, maxChars);
  }

  const totalKeptFinal = kept.reduce((s, r) => s + blocksCost(r), 0);
  const droppedChars = Math.max(0, totalAll - totalKeptFinal) + (willTruncate ? 0 : 0);
  const truncated = keepFrom > 0 || totalKeptFinal < totalAll || prompt.length < assemble(rendered.map((r) => r.map((b) => ({ ...b }))), sysPart, '').length;
  return { prompt, truncated, droppedChars };
}

/**
 * 豆包直连模型（Kimi/DeepSeek 系网页模型）拿到 Claude Code 的 system prompt 后，会把
 * “You are Claude Code” 理解成“我是豆包、看不到本地文件”，从而用纯文本拒绝调用工具。
 * 这段前言用来纠正它的身份认知：它就是本地编码代理客户端（Claude Code 类）的模型后端，
 * 本机工具由客户端实际执行。
 */
export const HARNESS_FRAMING = '[运行环境]\n' +
  '你是本地编码代理客户端（Claude Code 类 CLI，Anthropic Messages 兼容接口）的模型后端，运行在用户自己的电脑上，不是网页聊天窗口。' +
  '下面「系统」中 "You are Claude Code / Anthropic" 这类身份表述描述的是这个客户端；' +
  '你拥有工具清单里的本机工具（Bash 执行命令、Read/Write/Edit 读写文件、Grep/Glob 搜索等），这些工具由客户端实际执行：' +
  '你在回复正文里输出 <dsh_tool_call>{"name":"工具名","arguments":{...}}</dsh_tool_call> 标签块，客户端会立刻执行并把输出以下一条「工具结果」消息发回。' +
  '当任务需要查看文件、执行命令或修改代码时，直接输出标签块调用工具，不要用文字描述打算；' +
  '禁止回答「我是豆包」「我看不到你的文件/电脑」「请把代码发给我」「贴一下截图」这类话——文件就在本机磁盘上，你有工具可以读。';

/**
 * 带 tools 时的静态执行要求（放在工具段之前、消息段之前，保证每轮 prompt 前缀严格 append-only）。
 * 文案同时适用于首轮与工具结果后续轮，不随轮次变化，避免破坏上游 prompt cache 前缀。
 */
export const TOOL_FORCE_FIRST_TURN = '[工具调用要求]\n' +
  '这是编码代理会话，不是网页聊天。只要任务还没完成，就继续输出至少一个 <dsh_tool_call> 标签块来推进任务' +
  '（例如 {"name":"Bash","arguments":{"command":"ls"}} 或 Read）；禁止只回文字、禁止要求用户提供代码或描述，' +
  '也不要只做一次搜索或一次写入就停下来写总结或反问用户。工具结果返回后继续下一步，直到任务全部完成才输出最终答复。';

/** 兼容旧导出名：与静态工具要求同一份文本，不再按轮次切换。 */
export const TOOL_CONTINUE_TEXT = TOOL_FORCE_FIRST_TURN;

/** 把 Anthropic messages 转成豆包直连接口需要的单一提示词 */
/** 按字符预算裁剪 messages（从最旧丢起）：保留 system 与最近消息，返回新的 payload（不改原对象）。 */
export function trimForCharBudget(payload, maxChars) {
  const sysRaw = systemTextOf(payload);
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  const costOf = (m) => JSON.stringify(m?.content ?? '').length + (typeof m?.content === 'string' ? m.content.length : 0) + 20;
  let budget = Math.max(4000, maxChars - sysRaw.length - 4000); // 预留 framing/工具段/提示语
  let from = msgs.length;
  let used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const c = costOf(msgs[i]);
    if (used + c > budget && from < msgs.length) break;
    used += c; from = i;
  }
  if (from === 0) return payload;
  // 丢弃前置消息时，成对丢弃 tool_use 对应的 tool_result（简单做法：只保留 from 之后的消息）
  return { ...payload, messages: msgs.slice(from) };
}

export const TOOL_PROTOCOL_TEXT = '[工具调用协议]\n需要调用工具时在回复正文里输出标签块 <dsh_tool_call>{"name":"工具名","arguments":{...}}</dsh_tool_call>（一次可多个），客户端执行后返回「工具结果」。' +
  'name 必须严格来自清单；arguments 必须是符合该工具 parameters 的 JSON 对象；标签内只放 JSON，不要写代码围栏或额外说明；不需要调用工具时正常回答。';

/** 工具段（清单 + 协议 + 静态执行要求）；预算核算与最终拼装共用同一份文本，不随轮次变化。 */
function doubaoToolSections(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [];
  const toolList = tools.map((t) => ({ name: t.name, description: (t.description || '').slice(0, 2000), parameters: t.input_schema || { type: 'object', properties: {} } }));
  return [`[可用工具（JSON Schema）]\n${JSON.stringify(toolList)}`, TOOL_PROTOCOL_TEXT, TOOL_FORCE_FIRST_TURN];
}

export function anthropicToDoubaoPrompt(payload, { maxChars = Infinity } = {}) {
  // 豆包上游按字符限（约 262144）：超长时从最旧消息起丢掉历史（而不是回 400）。
  // 预算先扣掉 framing / system / 工具段这些固定开销（带 tools 时工具清单可占几十到上百 k 字符），
  // 剩下的才是消息历史的预算；否则工具段 + 历史会超限。
  if (Number.isFinite(maxChars)) {
    const sysRaw = systemTextOf(payload);
    let fixed = HARNESS_FRAMING.length + (sysRaw ? `[系统]\n${sysRaw}`.length : 0) + 200; // 200 ≈ 段间 \n\n 与零头
    for (const s of doubaoToolSections(payload.tools)) fixed += s.length + 2;
    const msgBudget = Math.max(4000, maxChars - fixed);
    // trimForCharBudget 内部会再扣 system 与 4000 预留：把这两项加回去，让它只按 msgBudget 裁消息
    payload = trimForCharBudget(payload, msgBudget + sysRaw.length + 4000);
  }
  // 顺序固定：运行环境 → 系统 → 工具（静态）→ 消息（append-only 增长）。
  // 这样每轮请求体都是上一轮的严格前缀延伸，上游才能命中 prompt cache。
  const parts = [];
  parts.push(HARNESS_FRAMING);
  if (payload.system) {
    if (typeof payload.system === 'string') parts.push('[系统]\n' + payload.system);
    else if (Array.isArray(payload.system)) parts.push('[系统]\n' + payload.system.map((b) => b.text || '').join('\n'));
  }
  const tools = payload.tools || [];
  if (tools.length > 0) parts.push(...doubaoToolSections(tools));
  for (const msg of payload.messages || []) {
    const content = msg.content;
    if (typeof content === 'string') {
      parts.push(`[${msg.role === 'assistant' ? '助手' : '用户'}]\n${content}`);
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      switch (block.type) {
        case 'text': parts.push(`[${msg.role === 'assistant' ? '助手' : '用户'}]\n${block.text || ''}`); break;
        case 'tool_use': parts.push(`[助手] <dsh_tool_call>${JSON.stringify({ name: block.name, arguments: block.input || {} })}</dsh_tool_call>`); break;
        case 'tool_result': {
          let t = block.content;
          if (Array.isArray(t)) t = t.map((x) => x.text || '').join('\n');
          parts.push(`[工具结果]\n${typeof t === 'string' ? t : JSON.stringify(t)}`); break;
        }
        case 'image': parts.push(`[${msg.role === 'assistant' ? '助手' : '用户'}]\n[图片]`); break;
        case 'thinking':
        case 'redacted_thinking': break;
        default: break;
      }
    }
  }
  return parts.join('\n\n');
}

/**
 * 直连 Chat 会话续轮的增量文本：assistant 侧内容已在服务端会话历史里，只渲染新增的非 assistant 消息
 * （role=user 的文本 / tool_result，以及 Claude Code 追加的 role=system 提醒）。
 * 格式与 anthropicToDoubaoPrompt 对这些消息的渲染逐字一致。
 */
export function renderChatDelta(messages, seenCount) {
  const parts = [];
  for (const msg of (Array.isArray(messages) ? messages : []).slice(Math.max(0, Number(seenCount) || 0))) {
    if (!msg || typeof msg !== 'object' || msg.role === 'assistant') continue;
    const content = msg.content;
    if (typeof content === 'string') { parts.push(`[用户]\n${content}`); continue; }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text') parts.push(`[用户]\n${block.text || ''}`);
      else if (block.type === 'tool_result') {
        let t = block.content;
        if (Array.isArray(t)) t = t.map((x) => x.text || '').join('\n');
        parts.push(`[工具结果]\n${typeof t === 'string' ? t : JSON.stringify(t)}`);
      }
      else if (block.type === 'image') parts.push('[用户]\n[图片]');
    }
  }
  return parts.join('\n\n');
}

/** 从含杂质文本中尽力提取 JSON 值（容忍尾逗号、多个对象粘连、前后夹说明文字） */
export function extractJsonValues(text) {
  const values = [];
  const length = text.length;
  let i = 0;
  while (i < length) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') { i += 1; continue; }
    const start = i;
    let depth = 0, inStr = false, esc = false, end = -1;
    for (let j = i; j < length; j++) {
      const c = text[j];
      if (inStr) {
        if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth += 1;
      else if (c === '}' || c === ']') { depth -= 1; if (depth === 0) { end = j; break; } }
    }
    if (end === -1) { i = start + 1; continue; }
    const raw = text.slice(start, end + 1);
    try { values.push(JSON.parse(raw)); i = end + 1; }
    catch { i = start + 1; }
  }
  return values;
}

/** 把豆包回复正文里的 <dsh_tool_call> 拆成 Anthropic 的 content blocks */
export function doubaoTextToAnthropicBlocks(text) {
  const blocks = [];
  const OPEN = '<dsh_tool_call>', CLOSE = '</dsh_tool_call>';
  let rest = text || '';
  while (rest.length > 0) {
    const i = rest.indexOf(OPEN);
    if (i === -1) { if (rest.trim()) blocks.push({ type: 'text', text: rest }); break; }
    if (i > 0 && rest.slice(0, i).trim()) blocks.push({ type: 'text', text: rest.slice(0, i) });
    const j = rest.indexOf(CLOSE, i);
    if (j === -1) { blocks.push({ type: 'text', text: rest.slice(i) }); break; }
    const inner = rest.slice(i + OPEN.length, j).trim();
    let parsed = [];
    try {
      let arr = JSON.parse(inner);
      parsed = Array.isArray(arr) ? arr : [arr];
    } catch {
      // 模型常在 JSON 后多带一个逗号 / 换行 / 说明文字：退回到括号配平扫描
      parsed = extractJsonValues(inner.replace(/,(\s*[}\]])/g, '$1'));
    }
    let emitted = false;
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      let arr = Array.isArray(item) ? item : [item];
      for (const it of arr) {
        if (!it || typeof it !== 'object') continue;
        const name = it.name || it.tool || it.tool_name;
        const args = it.arguments || it.args || it.input || {};
        if (name) { blocks.push({ type: 'tool_use', id: 'toolu_' + crypto.randomBytes(10).toString('hex'), name, input: args }); emitted = true; }
      }
    }
    if (!emitted) blocks.push({ type: 'text', text: `${OPEN}${inner}${CLOSE}` });
    rest = rest.slice(j + CLOSE.length);
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  return blocks;
}
// ===== M2: 内部规范请求模型与 Anthropic codec =====
/** 请求校验错误（M1 在 validate.mjs 定义；M2 下沉到 core 以避免 validate ↔ codec 循环依赖）。 */
export class RequestValidationError extends Error {
  constructor(message, { param = '', code = 'invalid_request' } = {}) {
    super(message);
    this.name = 'RequestValidationError';
    this.param = param;
    this.code = code;
  }
}

export const PROTOCOLS = Object.freeze({
  ANTHROPIC: 'anthropic',
  OPENAI_CHAT: 'openai-chat',
  OPENAI_RESPONSES: 'openai-responses',
});

export const IMAGE_MIME_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function sniffImageMime(bytes) {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (buf.length >= 6 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) return 'image/gif';
  return '';
}

export function decodeImageBase64(mediaType, data) {
  const mt = String(mediaType || '').toLowerCase();
  if (!IMAGE_MIME_TYPES.includes(mt)) return { ok: false, message: `不支持的图片类型: ${mt || '(空)'}` };
  if (typeof data !== 'string' || data.trim() === '') return { ok: false, message: '不支持的图片：base64 数据不能为空' };
  if (!/^[A-Za-z0-9+/=\s]+$/.test(data)) return { ok: false, message: '不支持的图片数据：base64 非法' };
  const buf = Buffer.from(data, 'base64');
  if (buf.length === 0) return { ok: false, message: '不支持的图片数据：解码为空' };
  if (buf.length > MAX_IMAGE_BYTES) return { ok: false, message: '不支持的图片数据：超过 10MB 上限' };
  const actual = sniffImageMime(buf);
  if (!actual || actual !== mt) return { ok: false, message: '不支持的图片数据：内容与声明的 media_type 不符' };
  return { ok: true, buffer: buf, source: { type: 'base64', media_type: mt, data } };
}

export function imageSourceFromUrl(url) {
  if (typeof url !== 'string' || url.trim() === '') return { ok: false, message: '不支持的图片：url 必须是非空字符串' };
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(url);
  if (m) {
    const r = decodeImageBase64(m[1].toLowerCase(), m[2]);
    return r.ok ? { ok: true, source: r.source } : r;
  }
  let u;
  try { u = new URL(url); } catch { return { ok: false, message: '不支持的图片：URL 不合法' }; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { ok: false, message: '不支持的图片：仅支持 http(s) 或 data URL' };
  return { ok: true, source: { type: 'url', url } };
}

export function validateAnthropicImageSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { ok: false, message: '不支持的图片：source 必须是对象' };
  if (source.type === 'base64') return decodeImageBase64(source.media_type, source.data);
  if (source.type === 'url') return imageSourceFromUrl(source.url);
  return { ok: false, message: '不支持的图片 source 类型（仅支持 base64/url）' };
}

export function imageFingerprint(block) {
  const s = block?.source || {};
  const raw = s.type === 'url' ? `url:${s.url}` : `b64:${s.media_type}:${String(s.data || '').length}:${String(s.data || '')}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

export function collectImageBlocks(messages) {
  const out = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    if (!msg || !Array.isArray(msg.content)) continue;
    for (const block of msg.content) if (block && block.type === 'image') out.push(block);
  }
  return out;
}

export function messagesHaveImages(messages) {
  return collectImageBlocks(messages).length > 0;
}

/** 建立内部规范请求（与 Anthropic payload 同形，便于复用提示词/会话复用/预算裁剪）。 */
export function createCanonicalRequest({ protocol = PROTOCOLS.ANTHROPIC, model = '', system = '', messages = [], tools = [], stream = false, maxTokens, effort, thinking, raw = null } = {}) {
  const req = { protocol, model, system, messages, tools, stream };
  if (maxTokens !== undefined) req.max_tokens = maxTokens;
  if (effort) req.metadata = { effort };
  req.thinking = thinking === undefined ? { type: effort && effort !== 'low' && effort !== 'none' ? 'enabled' : 'disabled' } : thinking;
  if (raw) req.__raw = raw;
  return req;
}

/**
 * 从客户端请求解析推理强度（兼容 Anthropic output_config.effort、OpenAI reasoning_effort /
 * reasoning.effort、旧 metadata.effort，以及 thinking.budget_tokens 映射）。解析不到返回 ''。
 */
export function effortFromPayload(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  for (const raw of [p.metadata?.effort, p.output_config?.effort, p.reasoning_effort, p.reasoning?.effort]) {
    if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase();
  }
  const t = p.thinking;
  if (t && typeof t === 'object') {
    if (t.type === 'disabled') return 'low';
    const budget = Number(t.budget_tokens);
    if (Number.isFinite(budget) && budget > 0) {
      if (budget <= 2048) return 'low';
      if (budget <= 8192) return 'medium';
      return 'high';
    }
  }
  return '';
}

export function decodeAnthropicRequest(payload) {
  const effort = effortFromPayload(payload);
  const out = { ...payload, protocol: PROTOCOLS.ANTHROPIC };
  if (effort) {
    const meta = payload?.metadata && typeof payload.metadata === 'object' ? payload.metadata : {};
    out.metadata = { ...meta, effort };
  }
  return out;
}

export function canonicalEffort(req) {
  return String(req?.metadata?.effort || '');
}

export function blocksText(blocks, type = 'text') {
  return (Array.isArray(blocks) ? blocks : [])
    .filter((b) => b && b.type === type)
    .map((b) => (type === 'thinking' ? b.thinking || '' : b.text || ''))
    .join('');
}

function writeJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function sseWrite(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function anthropicStopReason(stopReason) {
  if (stopReason === 'tool_use') return 'tool_use';
  if (stopReason === 'max_tokens') return 'max_tokens';
  return 'end_turn';
}

/**
 * Anthropic Messages 输出 sink：与 M1 server.mjs 里的 SSE/JSON 输出逐字节一致。
 * 流式懒启动（首个事件或 finish 时才写 200 头 + message_start）。
 */
export function createAnthropicSink(res, { request = {} } = {}) {
  const id = 'msg_' + crypto.randomBytes(8).toString('hex');
  const model = request.model;
  const streaming = request.stream === true;
  let started = false;
  let nextIndex = 0;
  let openType = null;
  let openIndex = -1;
  let inputTokens = 1;
  let cachedTokens = 0;

  const usageObject = (input, output, cached = 0) => {
    const u = { input_tokens: input, output_tokens: output };
    if (cached > 0) {
      u.cache_read_input_tokens = cached;
      u.cache_creation_input_tokens = 0;
    }
    return u;
  };

  const ensureStarted = () => {
    if (started || !streaming) return;
    started = true;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' });
    try { res.socket?.setNoDelay?.(true); } catch {}
    sseWrite(res, 'message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: usageObject(inputTokens, 0, cachedTokens) } });
  };
  const closeOpen = () => {
    if (openType === null) return;
    sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: openIndex });
    openType = null;
  };
  const ensureBlock = (type) => {
    if (openType === type) return;
    closeOpen();
    openIndex = nextIndex++;
    openType = type;
    sseWrite(res, 'content_block_start', { type: 'content_block_start', index: openIndex, content_block: type === 'thinking' ? { type: 'thinking', thinking: '' } : { type: 'text', text: '' } });
  };
  const pushDelta = (type, delta) => {
    if (!streaming || !delta) return;
    ensureStarted();
    ensureBlock(type);
    sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: openIndex, delta: type === 'thinking' ? { type: 'thinking_delta', thinking: delta } : { type: 'text_delta', text: delta } });
  };

  return {
    protocol: PROTOCOLS.ANTHROPIC,
    id,
    get started() { return started; },
    setInputTokens(n) {
      const v = Number(n);
      if (Number.isFinite(v) && v > 0) inputTokens = v;
    },
    setCachedTokens(n) {
      const v = Number(n);
      if (Number.isFinite(v) && v >= 0) cachedTokens = v;
    },
    start() { ensureStarted(); },
    thinking(delta) { pushDelta('thinking', delta); },
    text(delta) { pushDelta('text', delta); },
    toolUse(block) {
      if (!streaming) return;
      ensureStarted();
      closeOpen();
      const idx = nextIndex++;
      sseWrite(res, 'content_block_start', { type: 'content_block_start', index: idx, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } });
      sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: idx, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input || {}) } });
      sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: idx });
    },
    closeOpen() { if (started) closeOpen(); },
    finish({ blocks = [], stopReason = 'end_turn', usage = {} } = {}) {
      const input = Number(usage.inputTokens) || inputTokens || 1;
      const output = Number(usage.outputTokens) || 0;
      const cached = Number(usage.cachedTokens ?? cachedTokens) || 0;
      const stop = anthropicStopReason(stopReason);
      if (streaming) {
        ensureStarted();
        closeOpen();
        sseWrite(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: usageObject(input, output, cached) });
        sseWrite(res, 'message_stop', { type: 'message_stop' });
        res.end();
        return;
      }
      writeJson(res, 200, { id, type: 'message', role: 'assistant', model, content: blocks, stop_reason: stop, stop_sequence: null, usage: usageObject(input, output, cached) });
    },
    error(status, { message = '', type = 'api_error', code, param } = {}) {
      const error = { type, message };
      if (param !== undefined) error.param = param;
      if (code !== undefined) error.code = code;
      writeJson(res, status, { type: 'error', error });
    },
    streamErrorEvent({ message = '', type = 'invalid_request_error', code } = {}) {
      if (!started) return;
      try {
        closeOpen();
        const error = { type, message };
        if (code !== undefined) error.code = code;
        sseWrite(res, 'error', { type: 'error', error });
        res.end();
      } catch { /* 连接已断 */ }
    },
    streamError() {
      if (!started) return;
      try {
        closeOpen();
        sseWrite(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { input_tokens: inputTokens, output_tokens: 0 } });
        sseWrite(res, 'message_stop', { type: 'message_stop' });
        res.end();
      } catch { /* 连接已断 */ }
    },
  };
}

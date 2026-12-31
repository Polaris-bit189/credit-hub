#!/usr/bin/env node
/**
 * 豆包直连反代（Anthropic Messages 兼容），端口 8791
 *
 * 基于 dsh-connect-doubao-cli 的直连协议（lib/direct-api.js + lib/direct-auth.js）：
 * 用豆包 App 扫码登录的 Cookie 直接请求 /chat/completion SSE，再换算成 Anthropic 的
 * /v1/messages 响应（含 tool use 文本标签协议）。
 *
 * 多账号：每个账号一个 state 文件（doubao-auth-<slot>.json），请求轮询 / 故障转移。
 * 登录：GET /login/start?slot=1 返回二维码 data URL；GET /login/poll?slot=1&loginId=...
 *
 * 无额外依赖，只用 Node 内置模块 + 同目录的直连模块。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { createDirectAuth, DIRECT_BASE_URL } from './direct-auth.js';
import { createDirectClient, parseActionBarModels, DIRECT_BOT_ID, buildQueryParams } from './direct-api.js';
import { fetchDoubaoCredit, fetchDoubaoAccountInfo } from './credit.js';
import { createAcpRunner, toBridgeTools, buildToolGuide } from './acp-runner.js';
import { CHAT_IDLE_MS, MAX_CHAT_CONVERSATIONS, newChatConversation, nextChatConversation, chatSnapshot, chatReuseRejectReason, chatDeltaFor } from './chat-reuse.mjs';
import { initProfiles, listAcpAccounts, listAdminCliAccounts, markCooldown, clearBalanceCache, startCliLogin, waitQrPath, cancelCliLogin, loginInProgress, readProfile } from './cli-profiles.mjs';
import { estimateTokens, estimateRequestTokens } from '../lib/tokens.mjs';
import { isTooLong } from '../lib/upstream-errors.mjs';
import { anthropicToAcpPrompt, anthropicToDoubaoPrompt, doubaoTextToAnthropicBlocks, buildAcpPrompt, DOUBAO_INPUT_CHAR_LIMIT, DOUBAO_CLI_OVERHEAD_RESERVE } from './messages-format.mjs';
import { cliLoginPage } from './cli-login-page.mjs';
import { validateAnthropicMessages, protocolErrorBody, RequestValidationError } from './validate.mjs';
import { createUsageLog } from './usage.mjs';
import { createSlotLimiter } from './limits.mjs';
import { mergeCatalog, modelListPayload } from './catalog.mjs';
import { decodeAnthropicRequest, createAnthropicSink, collectImageBlocks, messagesHaveImages } from './core/request.mjs';
import { createImageUploader, resolveImageSource, ImageUploadError } from './image-upload.mjs';
import { fetchQuotaView, createCheckinService, QUOTA_TIMEOUT_MS, CHECKIN_TIMEOUT_MS } from './quota.mjs';
import { finishAcpStreamError, finishChatStreamError } from './core/stream-errors.mjs';
import { decodeOpenAIChatRequest, createOpenAIChatSink, openaiErrorBody } from './core/openai-chat.mjs';
import { createResponseStore, responseOwner, ResponseStoreError } from './responses-store.mjs';
import { decodeResponsesRequest, validateResponsesRequest, createResponsesSink, canonicalAssistantFromOutput, responsesUsage } from './core/responses.mjs';
import { createMemoryResponse, createCaptureSink } from './core/capture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.DOUBAO_PROXY_CONFIG || path.join(__dirname, 'doubao-config.json');
// 数据目录（账号态 / CLI profiles）：默认就是本目录；测试或隔离部署可用 DOUBAO_PROXY_DATA 指到别处
const DATA_DIR = process.env.DOUBAO_PROXY_DATA || __dirname;

function loadCfg() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')); } catch { return { listen: '127.0.0.1:8791', apiKey: 'doubao-local-key', slots: 2 }; }
}
const cfg = loadCfg();
const usageLog = createUsageLog({ dataDir: DATA_DIR });
const limiter = createSlotLimiter({ config: cfg.limits });
const responseStore = createResponseStore({ dataDir: DATA_DIR });
const apiOwner = responseOwner(cfg.apiKey || '');
const imageUploader = createImageUploader({ baseUrl: DIRECT_BASE_URL });
const quotaTimeoutMs = Number(cfg.quotaTimeoutMs) > 0 ? Number(cfg.quotaTimeoutMs) : QUOTA_TIMEOUT_MS;
const checkinTimeoutMs = Number(cfg.checkinTimeoutMs) > 0 ? Number(cfg.checkinTimeoutMs) : CHECKIN_TIMEOUT_MS;
const checkinService = createCheckinService({
  execImpl: execFile, scriptPath: path.join(__dirname, 'checkin.mjs'), cwd: __dirname, timeoutMs: checkinTimeoutMs,
});
let lastBenefits = { quota: null, checkin: null };
const SLOT_COUNT = Math.max(1, Number(cfg.slots) || 2);
initProfiles(SLOT_COUNT); // 建 cli-profiles/slot-*/ 目录（ACP 多账号用）
const slots = []; // index 1..SLOT_COUNT
for (let i = 1; i <= SLOT_COUNT; i++) {
  const statePath = path.join(DATA_DIR, `doubao-auth-${i}.json`);
  // 测试隔离模式（DOUBAO_PROXY_DATA 指向临时目录）：不读本机浏览器 Cookie / 本机 CLI 登录态，
  // 否则隔离实例会借着宿主真实 Cookie 真打豆包外网（慢且消耗真实额度）
  const isolated = !!process.env.DOUBAO_PROXY_DATA;
  const auth = createDirectAuth({
    statePath,
    getConfig: () => ({ checkinCookie: '' }),
    ...(isolated ? { discoverCookie: async () => undefined, loadCliSession: () => undefined, queryCliDevice: () => undefined } : {}),
  });
  const slot = { index: i, statePath, auth, client: null, models: null, modelsAt: 0, runtimeDevice: null };
  slot.client = createDirectClient({ auth, findModel: (id) => slotFindModel(slot, id) });
  slots.push(slot);
}

function slotFindModel(slot, id) {
  const models = slot.models || [];
  return models.find((m) => m.id === id || m.name === id);
}

let rr = 0;
let balanceOrder = null; // slot 数组，按余额降序（异步刷新）
async function refreshBalanceOrder() {
  try {
    const rows = await Promise.all(slots.map(async (slot) => {
      try {
        const cookie = await slot.auth.resolveCookie();
        if (!cookie) return { slot, balance: -1 };
        const amount = await fetchDoubaoCredit({ cookie, timeoutMs: 8000 });
        return { slot, balance: Number.isFinite(amount) ? amount : -1 };
      } catch { return { slot, balance: -1 }; }
    }));
    balanceOrder = rows.filter((r) => r.balance >= 0).sort((a, b) => b.balance - a.balance).map((r) => r.slot);
  } catch { balanceOrder = null; }
}
async function pickSlot() {
  // 优先按余额从多到少（同步快照）；快照缺失时才轮询。resolveCookie 是异步的，必须 await 才知道是否真的已登录
  if (balanceOrder && balanceOrder.length > 0) {
    for (const slot of balanceOrder) {
      try { if (await slot.auth.resolveCookie()) return slot; } catch {}
    }
  }
  for (let k = 0; k < SLOT_COUNT; k++) {
    const slot = slots[(rr + k) % SLOT_COUNT];
    rr = (rr + 1) % SLOT_COUNT;
    try { if (await slot.auth.resolveCookie()) return slot; } catch {}
  }
  return slots[0];
}
// 启动后异步刷新余额序（不阻塞 listen），之后每 5 分钟刷新
refreshBalanceOrder();
const balanceTimer = setInterval(refreshBalanceOrder, 5 * 60 * 1000); balanceTimer.unref?.();

// ---- ACP / Task 模式通道（扣积分）：带 tools 的请求走豆包 CLI 的 Task 会话 + MCP 工具注入 ----
const ACP_WORKSPACE = process.env.DOUBAO_ACP_WORKSPACE || process.cwd();
const acpRunner = createAcpRunner({
  getConfig: () => ({ workspace: ACP_WORKSPACE, permissionMode: 'bypass_permissions', timeoutSeconds: 600 }),
  log: { warn: (m) => console.error('[acp]', String(m).slice(0, 400)) },
});
let acpEnabled = true;
const cliExePath = process.platform === 'win32' && process.env.LOCALAPPDATA
  ? path.join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe')
  : '';
if (String(process.env.DOUBAO_ACP_ENABLED ?? '').trim() === '0') {
  acpEnabled = false;
} else {
  try {
    const { existsSync } = await import('node:fs');
    acpEnabled = !!cliExePath && existsSync(cliExePath);
  } catch { acpEnabled = false; }
}
const startupChatToolsMode = String(process.env.DOUBAO_CHAT_TOOLS ?? cfg.chatTools ?? '').trim().toLowerCase();
const startupAllowDirectTools = String(process.env.DOUBAO_ALLOW_DIRECT_TOOLS ?? '').trim() === '1' || cfg.allowDirectToolFallback === true;
if (acpEnabled) {
  console.log('[doubao-proxy] ACP Task 通道已启用（路线 B：豆包 CLI + MCP 原生工具注入）');
} else if (startupChatToolsMode === 'expert' || startupChatToolsMode === 'fast' || startupAllowDirectTools) {
  console.warn('[doubao-proxy] ACP 未启用（未找到 doubao CLI），已按手动配置启用路线 A（直连 HTTP 文本标签工具调用）；注意路线 A 存在标签 JSON 畸形/Work 沙箱抢工具等可靠性风险，建议安装 doubao CLI 切换至路线 B');
} else {
  const msg = `[doubao-proxy] ACP 未启用（未找到 doubao CLI：${cliExePath || 'doubao'}），带 tools 的请求将 fail-close 拒绝（HTTP 503 acp_required）。`
    + '原因：路线 A（直连 HTTP + <dsh_tool_call> 文本标签）可靠性差，容易出现标签 JSON 畸形或被豆包 Work 沙箱抢工具卡死。'
    + '建议安装官方 doubao CLI 并在 /login/cli?slot=1 扫码登录启用路线 B（ACP + MCP）；'
    + '如仍需手动强行启用路线 A，请在 doubao-config.json 设置 "allowDirectToolFallback": true（或 "chatTools": "expert"）或设置环境变量 DOUBAO_ALLOW_DIRECT_TOOLS=1 后重启。';
  console.log(msg);
  console.error(msg);
}

async function ensureModels(slot, force = false) {
  if (slot.models && !force && nowMs() - slot.modelsAt < 600000) return slot.models;
  const [{ models }, devRes] = await Promise.all([
    slot.client.fetchModels(),
    slot.client.fetchDevices().catch(() => ({ devices: [] })),
  ]);
  if (devRes?.devices?.length) slot.runtimeDevice = devRes.devices[0];
  if (models && models.length) { slot.models = models; slot.modelsAt = nowMs(); return models; }
  return slot.models || [];
}
function nowMs() { return Date.now(); }

function json(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => { const c = []; req.on('data', (x) => c.push(x)); req.on('end', () => resolve(Buffer.concat(c))); req.on('error', reject); });
}
function authOk(req) {
  const expected = cfg && cfg.apiKey;
  if (!expected) return false;
  const key = req.headers['x-api-key'] || (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  return key === expected;
}

function requireOpenAIAuth(req, res) {
  if (authOk(req)) return true;
  json(res, 401, protocolErrorBody('openai-chat', 401, { message: 'invalid doubao api key', type: 'authentication_error', code: 'invalid_api_key' }));
  return false;
}

function sendValidationError(res, protocol, e) {
  if (protocol === 'anthropic') {
    return json(res, 400, protocolErrorBody('anthropic', 400, { message: e.message, type: 'invalid_request_error', param: e.param || undefined, code: e.code }));
  }
  return json(res, 400, protocolErrorBody(protocol, 400, { message: e.message, type: 'invalid_request_error', param: e.param || null, code: e.code }));
}

function sendSse(res, ev, data) {
  res.write(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** 上下文超长识别 / token 估算已统一到 ../lib/upstream-errors.mjs 与 ../lib/tokens.mjs */

/** 清掉某账号的余额缓存（失败后下轮重新查余额）。 */
function clearAccountBalanceCache(key) {
  if (!key) return;
  if (key === 'default') { clearBalanceCache('default'); return; }
  const m = /^slot-(\d+)$/.exec(String(key));
  if (m) clearBalanceCache(Number(m[1]));
}

/** ACP 多账号候选：已登录的豆包 CLI 账号（默认 profile + 各 slot profile），按余额降序，跳过冷却中的。 */
async function acpAccountCandidates(preferredKey = '') {
  const all = await listAcpAccounts(SLOT_COUNT);
  const now = Date.now();
  const byBalance = (a, b) => (b.balance ?? -1) - (a.balance ?? -1);
  const usable = all.filter((a) => a.loggedIn && !(a.cooldownUntil && a.cooldownUntil > now)).sort(byBalance);
  if (preferredKey) {
    const i = usable.findIndex((a) => (a.key || 'default') === preferredKey);
    if (i > 0) { const [hit] = usable.splice(i, 1); usable.unshift(hit); }
  }
  if (usable.length > 0) return usable;
  const logged = all.filter((a) => a.loggedIn).sort(byBalance);
  if (logged.length > 0) return [logged[0]]; // 全部冷却中：拿余额最高的兜底
  return [{ key: '', env: undefined }];      // 一个都没登录：仍按默认 profile 试一次（保持旧行为）
}

/** 带 tools 的请求走 ACP Task 通道（豆包 CLI，扣积分，MCP 工具注入） */
async function handleAcpMessages(req, res, payload, sink) {
  const metrics = payload.__metrics || null;
  if (messagesHaveImages(payload.messages)) {
    if (metrics) metrics.ok = false;
    return sink.error(400, {
      type: 'invalid_request_error',
      message: 'ACP Task 通道不支持图片输入（请使用无 tools 的直连 Chat，或配置 chatTools 走直连 Chat）',
      code: 'images_not_supported',
    });
  }
  const large = limiter.isLarge(Buffer.byteLength(JSON.stringify(payload || {})));
  const ac = new AbortController();
  let clientGone = false;
  let stopHeartbeat = () => {};
  // 注意：不能用 req.on('close') 判断客户端断开——请求体读完（readBody 之后）它就会触发，
  // 会把 clientGone 误判成「客户端已走」，导致占位 thinking / 心跳 / 流式写入全被跳过。
  // 与 runChatChannel 一致：用 res 的 close + !res.writableEnded，并立刻中止底层 ACP 回合以释放并发槽。
  res.on('close', () => { if (!res.writableEnded) { clientGone = true; stopHeartbeat(); ac.abort(); } });

  const guide = buildToolGuide(payload.tools || []);
  const promptText = payload.__acpPrompt || '';
  // 豆包 ACP 不回传 token 用量：按请求/响应文本做本地估算，至少让客户端有数可显。
  // 用实际注入的 schema 体积（核心工具）估算，而非全量 tools。
  const inputEstimate = estimateTokens(promptText + guide + JSON.stringify(toBridgeTools(payload.tools || []))) || 1;
  // 失败路径也记录本地估算输入 token
  if (metrics) metrics.inputEstimate = inputEstimate;
  sink.setInputTokens?.(inputEstimate);

  let streamedText = '';
  let streamedThought = '';
  // 模型真实吐出的内容是否已流出（用于判断出错时还能不能换账号重来 / 回 400）。
  // 开流占位（「已接收请求」thinking）不算真实内容。
  let streamedReal = false;
  const pushThought = (d) => {
    if (!payload.stream || clientGone || !d) return;
    sink.start();
    sink.thinking(d);
    streamedThought += d;
  };
  const pushText = (d) => {
    if (!payload.stream || clientGone || !d) return;
    sink.start();
    sink.text(d);
    streamedText += d;
  };

  const baseTask = {
    prompt: promptText,
    model: String(payload.model || ''),
    // Claude Code 开了 thinking 就把推理强度提一档，否则维持 low
    effort: payload.metadata?.effort || (payload.thinking && payload.thinking.type !== 'disabled' ? 'medium' : 'low'),
    tools: payload.tools || [],
    guide,
    system: payload.system,
    messages: payload.messages || [],
    signal: ac.signal,
    onThought: (d) => {
      if (!d) return;
      streamedReal = true;
      if (metrics && metrics.ttftMs === null) metrics.ttftMs = Date.now() - metrics.startedAt;
      pushThought(d);
    },
    onText: (d) => {
      if (!payload.stream || clientGone || !d) return;
      streamedReal = true;
      if (metrics && metrics.ttftMs === null) metrics.ttftMs = Date.now() - metrics.startedAt;
      pushText(d);
    },
  };

  // 恢复挂起会话（messages 里带 tool_result）时沿用原账号，不换号
  const lastMsg = Array.isArray(payload.messages) && payload.messages.length > 0 ? payload.messages[payload.messages.length - 1] : null;
  const resuming = !!(lastMsg && Array.isArray(lastMsg.content) && lastMsg.content.some((b) => b && b.type === 'tool_result'));
  const preferred = String(req.headers['x-doubao-account'] || '').trim();
  const candidates = resuming ? [{ key: '', env: undefined }] : await acpAccountCandidates(preferred);

  // 账号头必须先于 SSE 开流设置（占位 thinking 会把 headersSent 置真，之后再 setHeader 就不生效了）
  try { if (!res.headersSent && candidates[0]) res.setHeader('x-doubao-account', candidates[0].key || 'default'); } catch {}

  // ACP Task 通道的 CLI 不发 agent_thought_chunk（探针证实），不主动发点什么的话客户端
  // 整段等待期间（数秒到几十秒）看不到任何反馈。收到请求先塞一条 thinking 占位，
  // 之后 acp-runner 会把 CLI 的 tool-activity 进度也以 thinking 文本转发进来。
  if (payload.stream && !clientGone) pushThought('\n⏳ 豆包 Task 已接收请求，正在处理…\n');
  // 心跳：真实内容流出前每隔几秒补一行 thinking 进度，客户端界面就不会静默干等；
  // 一旦模型开始真实输出（streamedReal）就停止心跳，避免打断正文流。
  const hbStart = Date.now();
  if (payload.stream) {
    const timer = setInterval(() => {
      if (clientGone || res.writableEnded || streamedReal) return;
      const sec = Math.max(1, Math.round((Date.now() - hbStart) / 1000));
      pushThought(`· 仍在处理 ${sec}s\n`);
    }, 2500);
    timer.unref?.();
    stopHeartbeat = () => clearInterval(timer);
  }
  const tried = [];
  let outcome = null;
  let usedKey = '';
  for (const acct of candidates) {
    if (clientGone) { if (metrics) metrics.ok = false; return; }
    const acctName = acct.key || 'default';
    const lease = await limiter.acquire(acctName, { large });
    if (!lease.ok) {
      tried.push(`${acctName}: ${lease.reason === 'large_budget' ? '大请求配额已满' : '并发排队超时'}`);
      console.error(`[acp] 账号 ${acctName} 跳过：${lease.reason}`);
      continue;
    }
    if (metrics) metrics.account = acctName;
    let refundLarge = false;
    try {
    // 流式响应在 runTask 里就可能开始写（onText→startSse），所以账号头要在尝试前就设好
    try { if (!res.headersSent) res.setHeader('x-doubao-account', acct.key || 'default'); } catch {}
    let out;
    try { out = await acpRunner.runTask({ ...baseTask, env: acct.env, accountKey: acct.key }); }
    catch (e) { out = { type: 'error', message: String(e?.message || e), localError: true }; }
    if (out && out.type !== 'error') {
      usedKey = out.accountKey || acct.key || 'default';
      console.error('[acp] 200 <- 账号 ' + usedKey);
      if (metrics) {
        metrics.ok = true;
        metrics.inputEstimate = inputEstimate;
        metrics.outputTokens = estimateTokens((out.text || streamedText || '') + (out.thought || streamedThought || '') + JSON.stringify(out.calls || []));
      }
    }
    outcome = out;
    if (out?.type !== 'error') break;
    if (out?.localError || clientGone) refundLarge = true;
    const failKey = out?.accountKey || acct.key || '';
    const msg = String(out.message || '');
    // 客户端已断开、上下文超长、模型拒绝或已流出真实内容时，不再换账号也不误标账号冷却
    if (clientGone || isTooLong(msg) || /模型拒绝/.test(msg) || streamedReal) break;
    if (failKey) markCooldown(failKey, 60 * 1000);
    clearAccountBalanceCache(failKey);
    tried.push(`${failKey || 'default'}: ${msg.slice(0, 160)}`);
    console.error(`[acp] 账号 ${failKey || 'default'} 失败，尝试下一个：${msg.slice(0, 160)}`);
    } finally {
      lease.release({ refundLarge });
    }
  }
  if (!outcome) {
    outcome = { type: 'error', message: tried.length ? `所有豆包账号都被限额跳过: ${tried.join(' | ')}` : 'doubao ACP error' };
  }
  if (clientGone) { if (metrics) metrics.ok = false; stopHeartbeat(); return; }
  stopHeartbeat();
  const acctLabel = (outcome && outcome.accountKey) || usedKey || 'default';
  try { if (!res.headersSent) res.setHeader('x-doubao-account', acctLabel); } catch {}

  if (outcome.type === 'error') {
    if (metrics) metrics.ok = false;
    const msg = String(outcome.message || '');
    // 上下文超长：返回 Anthropic 400 invalid_request_error，Claude Code 收到 "prompt is too long" 会自动压缩再重试
    if (isTooLong(msg)) {
      const m = `prompt is too long: ${msg.slice(0, 200)}`;
      try { fs.appendFileSync(path.join(__dirname, '..', 'logs', 'pool-errors.log'), new Date().toISOString() + ' [doubao] toollong ' + m + '\n'); } catch {}
      if (sink.started) {
        // 占位 thinking 已经开流（200 头已发），400 已发不出去：用协议错误事件告知
        sink.streamErrorEvent({ message: m, type: 'invalid_request_error' });
        return;
      }
      return sink.error(400, { type: 'invalid_request_error', message: m });
    }
    const errMsg = tried.length > 0 ? `所有豆包账号都失败: ${tried.join(' | ')}` : (msg || 'doubao ACP error');
    if (payload.stream) {
      // Anthropic 保持 M1 空 finish；OpenAI 两协议走 streamError（失败帧，且不触发 onFinish 写缓存）
      finishAcpStreamError(sink, {
        message: errMsg,
        usage: { inputTokens: inputEstimate, outputTokens: estimateTokens(streamedText + streamedThought) },
        res,
      });
    } else {
      sink.error(502, { type: 'upstream_error', message: errMsg });
    }
    return;
  }

  // 文本/思考：流式已实时发过就不重复；非流式统一拼在 blocks 里
  const finalThought = payload.stream ? '' : (outcome.thought || streamedThought || '');
  const finalText = payload.stream ? '' : (outcome.text || streamedText || '');
  const blocks = [];
  if (finalThought) blocks.push({ type: 'thinking', thinking: finalThought, signature: '' });
  if (finalText) blocks.push({ type: 'text', text: finalText });
  for (const c of outcome.calls || []) {
    blocks.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input || {} });
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' });
  const hasTool = blocks.some((b) => b.type === 'tool_use');
  const outputEstimate = estimateTokens((outcome.text || streamedText || '') + (outcome.thought || streamedThought || '') + JSON.stringify(outcome.calls || []));
  const usage = { input_tokens: inputEstimate, output_tokens: outputEstimate };

  if (payload.stream) {
    sink.start();
    sink.closeOpen();
    for (const b of blocks) {
      if (b.type === 'tool_use') sink.toolUse(b);
    }
    sink.finish({ blocks, stopReason: hasTool ? 'tool_use' : 'end_turn', usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } });
    return;
  }

  sink.finish({ blocks, stopReason: hasTool ? 'tool_use' : 'end_turn', usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } });
}

function newMetrics() {
  return { startedAt: Date.now(), ttftMs: null, reuse: false, account: '', channel: 'chat', inputEstimate: null, cachedTokens: null, outputTokens: null, ok: undefined };
}

/** 按账号把当前请求消息里的图片上传为豆包上游附件（顺序与出现顺序一致）。 */
async function prepareSlotAttachments(slot, payload) {
  const blocks = collectImageBlocks(payload.messages);
  if (blocks.length === 0) return [];
  const cookie = await slot.auth.resolveCookie();
  if (!cookie) throw new ImageUploadError('豆包账号未登录，无法上传图片', { code: 'image_login_required', status: 401, stage: 'upload' });
  const attachments = [];
  for (const block of blocks) {
    const image = await resolveImageSource(block.source);
    const up = await imageUploader.upload({
      cookie, image, queryParams: buildQueryParams(slot.auth.deviceParams()),
    });
    attachments.push(up.attachment);
  }
  return attachments;
}

function promptPreviewOf(messages, maxLen = 40) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (!m || m.role !== 'user') continue;
    let text = '';
    if (typeof m.content === 'string') text = m.content;
    else if (Array.isArray(m.content)) {
      text = m.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join(' ');
    }
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean) return clean.length > maxLen ? clean.slice(0, maxLen) + '…' : clean;
  }
  return '';
}

function logIncomingRequest(req, payload, recordModel) {
  try {
    const h = req?.headers || {};
    const ua = String(h['user-agent'] || '-').slice(0, 120);
    const origin = String(h['origin'] || h['referer'] || '-').slice(0, 120);
    const remote = req?.socket ? `${req.socket.remoteAddress || ''}:${req.socket.remotePort || ''}` : '-';
    const model = recordModel !== undefined ? String(recordModel || '') : String(payload?.model || '');
    const preview = promptPreviewOf(payload?.messages, 40);
    console.error(`[doubao-proxy] req ${new Date().toISOString()} ${req?.method || 'POST'} ${req?.url || ''} model=${model} stream=${!!payload?.stream} from=${remote} ua=${JSON.stringify(ua)} origin=${JSON.stringify(origin)} preview=${JSON.stringify(preview)}`);
  } catch { /* 日志失败不影响主请求 */ }
}

/** 协议无关的请求收尾：统一异常标记与用量账本记录。 */
async function handleProtocol(req, res, { payload, sink, metrics, recordModel }) {
  logIncomingRequest(req, payload, recordModel);
  try {
    await dispatchMessages(req, res, payload, metrics, sink);
  } catch (e) {
    // 异常路径在 finally 记录前标记失败，避免 500 异常被记成 200 成功
    metrics.ok = false;
    if (!res.headersSent) metrics.errorStatus = 500;
    throw e;
  } finally {
    usageLog.record({
      channel: metrics.channel,
      ok: metrics.ok === true || (metrics.ok !== false && res.statusCode >= 200 && res.statusCode < 400),
      status: metrics.errorStatus ?? res.statusCode,
      model: recordModel !== undefined ? String(recordModel || '') : String(payload.model || ''),
      account: metrics.account || String(res.getHeader?.('x-doubao-account') || ''),
      durationMs: Date.now() - metrics.startedAt,
      ttftMs: metrics.ttftMs,
      inputTokens: metrics.inputEstimate,
      outputTokens: metrics.outputTokens,
      reuse: metrics.reuse === true,
      stream: !!payload.stream,
    });
  }
}

async function handleMessages(req, res) {
  if (!authOk(req)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid doubao api key' } });
  let payload;
  try { payload = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid json' } }); }
  try { validateAnthropicMessages(payload); }
  catch (e) {
    if (e instanceof RequestValidationError) return sendValidationError(res, 'anthropic', e);
    throw e;
  }
  const canonical = decodeAnthropicRequest(payload);
  const sink = createAnthropicSink(res, { request: canonical });
  const metrics = newMetrics();
  return await handleProtocol(req, res, { payload: canonical, sink, metrics, recordModel: payload.model });
}

async function handleChatCompletions(req, res) {
  if (!requireOpenAIAuth(req, res)) return;
  let payload;
  try { payload = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, openaiErrorBody({ message: 'invalid json', type: 'invalid_request_error', code: 'invalid_json' })); }
  let canonical;
  try { canonical = decodeOpenAIChatRequest(payload); }
  catch (e) {
    if (e instanceof RequestValidationError) return sendValidationError(res, 'openai-chat', e);
    throw e;
  }
  const sink = createOpenAIChatSink(res, { request: canonical, includeUsage: payload.stream_options?.include_usage === true });
  const metrics = newMetrics();
  return await handleProtocol(req, res, { payload: canonical, sink, metrics, recordModel: payload.model });
}

async function handleResponses(req, res) {
  if (!requireOpenAIAuth(req, res)) return;
  let payload;
  try { payload = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, openaiErrorBody({ message: 'invalid json', type: 'invalid_request_error', code: 'invalid_json' })); }
  try { validateResponsesRequest(payload); }
  catch (e) {
    if (e instanceof RequestValidationError) return sendValidationError(res, 'openai-responses', e);
    throw e;
  }
  let previousMessages = [];
  if (payload.previous_response_id !== undefined) {
    try {
      previousMessages = responseStore.get(apiOwner, payload.previous_response_id).history || [];
    } catch (e) {
      if (e instanceof ResponseStoreError) {
        return json(res, 400, openaiErrorBody({ message: `previous_response_id 不存在或已过期: ${payload.previous_response_id}`, type: 'invalid_request_error', param: 'previous_response_id', code: 'previous_response_not_found' }));
      }
      throw e;
    }
  }
  let canonical;
  try {
    canonical = decodeResponsesRequest(payload, {
      previousMessages,
      decodeReplay: (item) => responseStore.decode(apiOwner, payload.model, item),
    });
  } catch (e) {
    if (e instanceof RequestValidationError) return sendValidationError(res, 'openai-responses', e);
    throw e;
  }
  const shouldStore = payload.store !== false;
  const sink = createResponsesSink(res, {
    request: canonical,
    onFinish: (response) => {
      let out = response;
      if (canonical.includeEncryptedReasoning) out = responseStore.sealReasoning(apiOwner, out);
      if (shouldStore) {
        const assistant = canonicalAssistantFromOutput(out.output || []);
        responseStore.put(apiOwner, out, { history: [...canonical.messages, assistant], inputItems: canonical.inputItems || [] });
      }
      return out;
    },
  });
  const metrics = newMetrics();
  return await handleProtocol(req, res, { payload: canonical, sink, metrics, recordModel: payload.model });
}

const COMPACT_INSTRUCTION = '请把以上对话压缩成简洁的中文摘要，保留关键事实、决定、文件路径、命令与未完成的待办；只输出摘要正文。';

function responsesStoreError(res, e) {
  if (e instanceof ResponseStoreError) {
    return json(res, e.status || 404, openaiErrorBody({ message: e.message, type: 'invalid_request_error', code: e.code }));
  }
  throw e;
}

async function handleResponsesResource(req, res, url) {
  if (!requireOpenAIAuth(req, res)) return;
  const parts = url.pathname.split('/').filter(Boolean); // ['v1','responses',id] 或 [...,'input_items']
  if (parts.length < 3) return json(res, 404, openaiErrorBody({ message: 'not found', type: 'invalid_request_error', code: 'not_found' }));
  let id;
  try { id = decodeURIComponent(parts[2]); }
  catch { return json(res, 400, openaiErrorBody({ message: 'invalid response id', type: 'invalid_request_error', param: 'id', code: 'invalid_request' })); }
  if (parts.length === 4 && parts[3] === 'input_items' && req.method === 'GET') {
    try {
      const rec = responseStore.get(apiOwner, id);
      const data = rec.inputItems || [];
      return json(res, 200, { object: 'list', data, has_more: false, first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null });
    } catch (e) { return responsesStoreError(res, e); }
  }
  if (parts.length !== 3) return json(res, 404, openaiErrorBody({ message: 'not found', type: 'invalid_request_error', code: 'not_found' }));
  if (req.method === 'GET') {
    try { return json(res, 200, responseStore.get(apiOwner, id).response); }
    catch (e) { return responsesStoreError(res, e); }
  }
  if (req.method === 'DELETE') {
    try { responseStore.delete(apiOwner, id); return json(res, 200, { id, object: 'response.deleted', deleted: true }); }
    catch (e) { return responsesStoreError(res, e); }
  }
  return json(res, 404, openaiErrorBody({ message: 'not found', type: 'invalid_request_error', code: 'not_found' }));
}

async function handleResponsesCompact(req, res) {
  if (!requireOpenAIAuth(req, res)) return;
  let payload;
  try { payload = JSON.parse((await readBody(req)).toString('utf8')); } catch { return json(res, 400, openaiErrorBody({ message: 'invalid json', type: 'invalid_request_error', code: 'invalid_json' })); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return json(res, 400, openaiErrorBody({ message: '请求体必须是 JSON 对象', type: 'invalid_request_error' }));
  for (const key of Object.keys(payload)) {
    if (!['model', 'input', 'instructions', 'previous_response_id'].includes(key)) {
      return json(res, 400, openaiErrorBody({ message: `不支持的参数: ${key}`, type: 'invalid_request_error', param: key, code: 'unsupported_parameter' }));
    }
  }
  const compactBody = { model: payload.model, input: payload.input, store: false };
  if (payload.instructions !== undefined) compactBody.instructions = payload.instructions;
  if (payload.previous_response_id !== undefined) compactBody.previous_response_id = payload.previous_response_id;
  try { validateResponsesRequest(compactBody); }
  catch (e) {
    if (e instanceof RequestValidationError) return sendValidationError(res, 'openai-responses', e);
    throw e;
  }
  let previousMessages = [];
  if (payload.previous_response_id !== undefined) {
    try { previousMessages = responseStore.get(apiOwner, payload.previous_response_id).history || []; }
    catch (e) {
      if (e instanceof ResponseStoreError) return json(res, 400, openaiErrorBody({ message: `previous_response_id 不存在或已过期: ${payload.previous_response_id}`, type: 'invalid_request_error', param: 'previous_response_id', code: 'previous_response_not_found' }));
      throw e;
    }
  }
  let base;
  try {
    base = decodeResponsesRequest(compactBody, {
      previousMessages,
      decodeReplay: (item) => responseStore.decode(apiOwner, payload.model, item),
    });
  } catch (e) {
    if (e instanceof RequestValidationError) return sendValidationError(res, 'openai-responses', e);
    throw e;
  }
  const summaryPayload = {
    ...base,
    messages: [...base.messages, { role: 'user', content: [{ type: 'text', text: COMPACT_INSTRUCTION }] }],
    tools: [],
    stream: false,
  };
  delete summaryPayload.__raw;
  const memRes = createMemoryResponse();
  const capture = createCaptureSink();
  const metrics = newMetrics();
  try { await dispatchMessages({ headers: {} }, memRes, summaryPayload, metrics, capture); }
  catch (e) { console.error(`[doubao-proxy] compact 摘要失败: ${String(e?.message || e).slice(0, 200)}`); }
  const result = capture.result;
  if (!result || !result.ok) {
    const info = result?.error || {};
    return json(res, result?.status || 502, openaiErrorBody({ message: info.message || 'compact 摘要失败', type: info.type || 'upstream_error', code: info.code || 'upstream_error' }));
  }
  const summaryText = (result.blocks || []).filter((b) => b.type === 'text').map((b) => b.text || '').join('');
  if (!summaryText.trim()) return json(res, 502, openaiErrorBody({ message: 'compact 摘要为空', type: 'upstream_error', code: 'upstream_error' }));
  const compacted = [{ role: 'user', content: [{ type: 'text', text: `[历史压缩摘要]\n${summaryText}` }] }];
  let encrypted;
  try { encrypted = responseStore.encode(apiOwner, base.model, compacted, { kind: 'compaction' }); }
  catch (e) { return responsesStoreError(res, e); }
  return json(res, 200, {
    id: 'resp_' + crypto.randomBytes(12).toString('hex'),
    object: 'response.compaction',
    created_at: Math.floor(Date.now() / 1000),
    status: 'completed',
    model: base.model,
    output: [{ id: 'cmp_' + crypto.randomBytes(12).toString('hex'), type: 'compaction', encrypted_content: encrypted }],
    usage: responsesUsage(result.usage || {}),
  });
}

/** 按 tools 与配置选择通道（原 handleMessages 的通道路由部分，逻辑不变）。 */
async function dispatchMessages(req, res, payload, metrics, sink) {
  const hasTools = Array.isArray(payload.tools) && payload.tools.length > 0;
  const hasImages = messagesHaveImages(payload.messages);
  // 带 tools 时通道路由：
  //   - 默认（fail-close）：必须走路线 B（doubao CLI ACP + MCP 原生工具注入）；未安装 doubao CLI 时明确返回 503 并在日志声明原因，不再静默回退到不可靠的路线 A；
  //   - 手动启用路线 A：配置 allowDirectToolFallback=true（或环境变量 DOUBAO_ALLOW_DIRECT_TOOLS=1），或显式配置 chatTools='expert'|'fast'（DOUBAO_CHAT_TOOLS）。
  //   - 无 tools 的纯对话请求仍走直连 HTTP（runChatChannel）。
  const chatToolsMode = String(process.env.DOUBAO_CHAT_TOOLS ?? cfg.chatTools ?? '').trim().toLowerCase();
  const useChatTools = chatToolsMode === 'expert' || chatToolsMode === 'fast';
  const allowDirectTools = String(process.env.DOUBAO_ALLOW_DIRECT_TOOLS ?? '').trim() === '1' || cfg.allowDirectToolFallback === true;
  if (hasTools) {
    if (useChatTools) {
      const done = await runChatChannel(req, res, payload, { fallback: hasImages ? false : acpEnabled, chatModelMode: chatToolsMode, metrics, sink });
      if (done) return;
      // Chat 失败且尚未写响应（fallback: 非图片且有 ACP）：落到下面的 ACP 通道兜底
    }
    // 默认走 ACP Task 通道的带图请求：即使本机未启用 CLI 也交给 ACP 入口明确拒绝，不得静默丢图
    if (hasImages && !useChatTools) {
      metrics.channel = 'acp';
      metrics.account = '';
      payload.__metrics = metrics;
      return await handleAcpMessages(req, res, payload, sink);
    }
    if (!acpEnabled) {
      if (allowDirectTools) {
        if (!useChatTools) await runChatChannel(req, res, payload, { metrics, sink });
        return;
      }
      metrics.channel = 'acp';
      metrics.account = '';
      metrics.ok = false;
      metrics.errorStatus = 503;
      const reason = `带 tools 的请求已 fail-close 拒绝：未检测到官方 doubao CLI（${cliExePath || 'doubao'}），ACP 通道（路线 B）不可用。`
        + '路线 A（直连 HTTP + <dsh_tool_call> 文本标签）可靠性过差（易出现标签 JSON 畸形或被豆包 Work 内置沙箱抢工具卡死），已默认禁用。'
        + '建议安装 doubao CLI 并在 /login/cli?slot=1 扫码登录启用路线 B；'
        + '如确实需要手动启用路线 A，请在 doubao-config.json 设置 "allowDirectToolFallback": true（或 "chatTools": "expert"）或环境变量 DOUBAO_ALLOW_DIRECT_TOOLS=1 后重启 doubao-proxy。';
      console.error(`[doubao-proxy] 503 fail-close (acp_required): ${reason}`);
      sink.error(503, { type: 'api_error', code: 'acp_required', message: reason });
      return;
    }
    // 带 tools 的请求走 ACP Task 通道（Task 模式工具调用可靠、上下文另有截断兜底）
    // 豆包上游按字符卡上限（≈262144）：超过时从最旧的消息开始丢弃历史，而不是回 400 逼 Claude Code 整段压缩。
    // 预算还要扣掉工具引导语、MCP 工具 schema，以及豆包 CLI 自身的 system prompt 等不可控开销。
    const guide = buildToolGuide(payload.tools || []);
    // 实际注入豆包的只有核心工具 schema（toBridgeTools 按 CORE_MCP_TOOLS 过滤），其余工具降级为
    // guide 里的文本清单——预算要按「真实注入量」算，否则会把 ~188k 的全量 tools 当开销，
    // 把历史预算错误压到 ~57k。
    const injectedToolsJson = JSON.stringify(toBridgeTools(payload.tools || []));
    const charBudget = Math.max(8000, DOUBAO_INPUT_CHAR_LIMIT - DOUBAO_CLI_OVERHEAD_RESERVE - guide.length - injectedToolsJson.length);
    const built = buildAcpPrompt(payload, { maxChars: charBudget });
    payload.__acpPrompt = built.prompt;
    if (built.truncated) {
      payload.__acpTruncated = { droppedChars: built.droppedChars, promptChars: built.prompt.length, budget: charBudget };
      try { fs.appendFileSync(path.join(__dirname, '..', 'logs', 'pool-errors.log'), new Date().toISOString() + ` [doubao] truncated droppedChars=${built.droppedChars} promptChars=${built.prompt.length} budget=${charBudget}\n`); } catch {}
    }
    metrics.channel = 'acp';
    metrics.account = '';
    metrics.ttftMs = null;
    metrics.inputEstimate = null;
    metrics.outputTokens = null;
    metrics.ok = undefined;
    payload.__metrics = metrics;
    return await handleAcpMessages(req, res, payload, sink);
  }

  // 无 tools：直连 Chat 通道
  await runChatChannel(req, res, payload, { metrics, sink });
}

// ---- 直连 Chat 会话复用状态：conversation_id 续轮（对标 ACP 的空闲会话） ----
/** @type {Map<string, any>} */
const chatConversations = new Map();

function pruneChatConversations() {
  const now = Date.now();
  for (const [id, st] of chatConversations) {
    if (!st.lastUsedAt || now - st.lastUsedAt > CHAT_IDLE_MS) chatConversations.delete(id);
  }
  if (chatConversations.size > MAX_CHAT_CONVERSATIONS) {
    const sorted = [...chatConversations.entries()].sort((a, b) => (a[1].lastUsedAt || 0) - (b[1].lastUsedAt || 0));
    for (const [id] of sorted.slice(0, chatConversations.size - MAX_CHAT_CONVERSATIONS)) chatConversations.delete(id);
  }
}

/** 找一条可继续的 Chat 服务端会话；返回 { id, state, deltaText } 或 undefined。 */
function findChatConversation(reqMeta) {
  pruneChatConversations();
  for (const [id, state] of chatConversations) {
    const snap = chatSnapshot(state);
    if (chatReuseRejectReason(snap, reqMeta) === '') return { id, state, deltaText: chatDeltaFor(snap, reqMeta) };
  }
  return undefined;
}

/** 从模型目录里挑模型：优先尊重客户端请求的模型（不论 agentMode），找不到再按 Chat 模式回退。 */
function pickChatModeModel(models, chatModelMode, wantModel = '') {
  const all = Array.isArray(models) ? models : [];
  if (wantModel) {
    const exact = all.find((m) => m.id === wantModel || m.name === wantModel);
    if (exact) return exact;
  }
  const chatModels = all.filter((m) => Number(m?.agentMode) === 2);
  if (chatModels.length === 0) return undefined;
  const pick = (id, name) => chatModels.find((m) => String(m.id) === id) || chatModels.find((m) => String(m.name || '').toLowerCase() === name);
  return String(chatModelMode).toLowerCase() === 'fast'
    ? (pick('0', 'fast') || chatModels[0])
    : (pick('3', 'expert') || chatModels[0]);
}

/**
 * <dsh_tool_call> 标签的流式过滤器：标签内文本不外流（攒成 tags 最后统一转 tool_use 块），
 * 标签外的正文实时交给 onText；可能是一个未完成标签前缀的尾巴先留着等后续 delta。
 */
function createToolTagFilter({ onText }) {
  const OPEN = '<dsh_tool_call>';
  const CLOSE = '</dsh_tool_call>';
  let pending = '';
  const tags = [];
  const partialPrefixLen = (tail) => {
    const max = Math.min(tail.length, OPEN.length - 1);
    for (let len = max; len >= 1; len--) {
      if (OPEN.startsWith(tail.slice(tail.length - len))) return len;
    }
    return 0;
  };
  return {
    push(delta) {
      pending += String(delta || '');
      for (;;) {
        const i = pending.indexOf(OPEN);
        if (i === -1) {
          const keep = partialPrefixLen(pending);
          const safe = pending.slice(0, pending.length - keep);
          if (safe) { onText(safe); pending = pending.slice(safe.length); }
          return;
        }
        if (i > 0) { onText(pending.slice(0, i)); pending = pending.slice(i); }
        const j = pending.indexOf(CLOSE, OPEN.length);
        if (j === -1) return; // 标签还没闭合，等后续 delta
        tags.push(pending.slice(0, j + CLOSE.length));
        pending = pending.slice(j + CLOSE.length);
      }
    },
    finish() {
      if (pending) { onText(pending); pending = ''; } // 未闭合标签按正文兜底（与 doubaoTextToAnthropicBlocks 一致）
      return tags;
    },
  };
}

async function runChatChannel(req, res, payload, { fallback = false, chatModelMode = '', metrics = null, sink } = {}) {
  // 直连 Chat 通道（Cookie 直连 /chat/completion SSE，工具走 <dsh_tool_call> 文本标签协议）：
  //   - 每轮完整发送 append-only prompt：静态前缀（运行环境/系统/工具）在前、历史消息在后，
  //     请求体是上一轮的严格前缀延伸，不再用 conversation_id 只发增量把前缀剥掉；
  //   - chatModelMode='expert'/'fast' 只作为未指定模型时的回退；优先尊重客户端请求的模型；
  //   - 真流式：思考/正文 delta 一到达就写 Anthropic SSE；工具标签内文本不外流，最后统一转 tool_use 块。
  // 直连按字符预算裁剪旧历史（豆包上游上限 ~262144 字符）。
  const chatBudget = Math.max(8000, DOUBAO_INPUT_CHAR_LIMIT - DOUBAO_CLI_OVERHEAD_RESERVE);
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const hasImages = messagesHaveImages(messages);
  const wantModel = String(payload.model || 'auto');
  const preferred = String(req.headers['x-doubao-account'] || '').trim();
  const chatOrder = (balanceOrder && balanceOrder.length > 0)
    ? [...balanceOrder, ...slots.filter((s) => !balanceOrder.includes(s))]
    : [...slots];
  if (preferred) {
    const pi = chatOrder.findIndex((s) => (`slot-${s.index}` === preferred) || (s.index === 1 && preferred === 'default'));
    if (pi > 0) { const [hit] = chatOrder.splice(pi, 1); chatOrder.unshift(hit); }
  }
  const timeoutMs = Number(cfg.chatTimeoutMs) > 0 ? Number(cfg.chatTimeoutMs) : 300000;
  const chatTried = [];
  const large = limiter.isLarge(Buffer.byteLength(JSON.stringify(payload || {})));
  const markDelta = () => { if (metrics && metrics.ttftMs === null) metrics.ttftMs = Date.now() - metrics.startedAt; };

  // ---- 流式输出交给协议 sink（Anthropic / OpenAI Chat / Responses） ----
  let clientGone = false;
  const abortCtl = new AbortController();
  res.on('close', () => { if (!res.writableEnded) { clientGone = true; abortCtl.abort(); } });
  let inputEstimate = estimateRequestTokens(payload) || 1;
  let cachedEstimate = 0;
  let streamedReal = false;

  /** 按协议组装 usage：Anthropic 的 input_tokens 不含缓存，缓存上下文计入 cache_read_input_tokens；
   *  OpenAI/Responses 的 input/prompt_tokens 是总输入，缓存量放在 details.cached_tokens。 */
  const usageFor = (outputTokens) => {
    const total = Math.max(1, inputEstimate);
    const cached = Math.max(0, Math.min(total, cachedEstimate));
    if (sink.protocol === 'anthropic') {
      return { inputTokens: Math.max(1, total - cached), cachedTokens: cached, outputTokens };
    }
    return { inputTokens: total, cachedTokens: cached, outputTokens };
  };
  const writable = () => !!payload.stream && !clientGone && !res.writableEnded;
  const pushThought = (d) => {
    if (!writable() || !d) return;
    sink.start();
    sink.thinking(d);
  };
  const pushText = (d) => {
    if (!writable() || !d) return;
    sink.start();
    sink.text(d);
  };

  /** 一次上游尝试：runTask + 流式回调（流式时返回的 filter 里攒着工具标签）。 */
  const attempt = async (slot, e, text, convOpts, attachments = [], { cached = 0 } = {}) => {
    // usage 永远按完整客户端请求估算：复用会话时只发增量文本，但客户端上下文仍包含全部历史。
    inputEstimate = estimateRequestTokens(payload) || 1;
    cachedEstimate = Math.max(0, Math.min(inputEstimate, Number(cached) || 0));
    if (metrics) { metrics.inputEstimate = inputEstimate; metrics.cachedTokens = cachedEstimate; metrics.account = `slot-${slot.index}`; }
    sink.setCachedTokens?.(cachedEstimate);
    const sinkInput = sink.protocol === 'anthropic' ? Math.max(1, inputEstimate - cachedEstimate) : inputEstimate;
    sink.setInputTokens?.(sinkInput);
    let filter = null;
    let thought = '';
    if (payload.stream) filter = createToolTagFilter({ onText: (t) => pushText(t) });
    let outcome;
    try {
      outcome = await slot.client.runTask({
        prompt: text, model: e, modelEntry: e, effort: convOpts.effort, timeoutMs,
        runtimeDevice: slot.runtimeDevice || undefined,
        signal: abortCtl.signal,
        conversation: convOpts.conversation,
        localConversationId: convOpts.localConversationId,
        attachments,
        onThought: (d) => { if (payload.stream) streamedReal = true; if (d) markDelta(); thought += d; pushThought(d); },
        onText: (d) => { if (d) markDelta(); if (payload.stream) streamedReal = true; if (filter) filter.push(d); },
      });
    } catch (err) {
      outcome = { ok: false, errors: [String(err?.message || err)], code: '' };
    }
    return { outcome, filter, thought };
  };

  /** 成功收尾：流式走 sink 结束序列（标签→tool_use 块）；非流式交给 sink 输出协议 JSON。 */
  const finishOk = (r) => {
    const outcome = r.outcome;
    const text = String(outcome?.text ?? '');
    const outputEstimate = estimateTokens(text + r.thought);
    if (metrics) { metrics.ok = true; metrics.outputTokens = outputEstimate; }
    if (payload.stream) {
      // 必须在任何 content_block_* 之前开流（Anthropic 的 message_start 必须先于块事件）
      sink.start();
      sink.closeOpen();
      let hasTool = false;
      const tags = r.filter ? r.filter.finish() : [];
      if (tags.length > 0) {
        for (const b of doubaoTextToAnthropicBlocks(tags.join(''))) {
          if (b.type === 'tool_use') { hasTool = true; sink.toolUse(b); }
          else if (b.type === 'text' && b.text) pushText(b.text); // 解析失败的标签按正文补发
        }
      }
      sink.finish({ blocks: [], stopReason: hasTool ? 'tool_use' : 'end_turn', usage: usageFor(outputEstimate) });
      return;
    }
    const blocks = doubaoTextToAnthropicBlocks(text);
    if (r.thought) blocks.unshift({ type: 'thinking', thinking: r.thought, signature: '' });
    const hasTool = blocks.some((b) => b.type === 'tool_use');
    sink.finish({ blocks, stopReason: hasTool ? 'tool_use' : 'end_turn', usage: usageFor(outputEstimate) });
  };

  /** 流式已开但上游后续失败：交给 sink 收尾（无法再换号/回退 ACP）。 */
  const finishStreamError = (msg) => {
    console.error(`[doubao-proxy] chat 流式中途失败：${String(msg || '').slice(0, 200)}`);
    if (metrics) metrics.ok = false;
    finishChatStreamError(sink, msg, { res });
  };

  for (const slot of chatOrder) {
    if (clientGone) { if (metrics) metrics.ok = false; return true; }
    let hasCookie = false;
    try { hasCookie = !!(await slot.auth.resolveCookie()); } catch {}
    if (!hasCookie) { chatTried.push(`slot${slot.index}: 未登录`); continue; }
    const models = await ensureModels(slot);
    const e = chatModelMode
      ? pickChatModeModel(models, chatModelMode, wantModel)
      : (models.find((m) => m.id === wantModel || m.name === wantModel) || models.find((m) => m.isDefault) || models[0]);
    if (!e) { chatTried.push(`slot${slot.index}: ${chatModelMode ? `模型目录没有 Chat 模式 ${chatModelMode} 模型` : '模型目录为空'}`); continue; }
    const accountKey = `slot-${slot.index}`;
    const lease = await limiter.acquire(accountKey, { large });
    if (!lease.ok) {
      chatTried.push(`${accountKey}: ${lease.reason === 'large_budget' ? '大请求配额已满' : '并发排队超时'}`);
      continue;
    }
    try {
      const effort = String(payload.metadata?.effort || (chatModelMode ? (e.defaultEffort || 'medium') : 'medium'));
      const reqMeta = { accountKey, tools: payload.tools || [], system: payload.system, messages, modelId: String(e.id), effort };
      try { if (!res.headersSent) res.setHeader('x-doubao-account', accountKey); } catch {}
      let attachments = [];
      if (hasImages) {
        try { attachments = await prepareSlotAttachments(slot, payload); }
        catch (err) {
          const ie = err instanceof ImageUploadError ? err : new ImageUploadError(String(err?.message || err), { code: 'image_upload_failed', status: 502, stage: 'upload' });
          if (ie.code === 'invalid_image_input' || ie.code === 'image_too_large') {
            if (metrics) metrics.ok = false;
            sink.error(ie.status === 413 ? 413 : 400, { type: 'invalid_request_error', message: ie.message, code: ie.code });
            return true;
          }
          chatTried.push(`slot${slot.index}: 图片处理失败(${ie.code}): ${String(ie.message || '').slice(0, 120)}`);
          if (metrics) metrics.imageError = { code: ie.code, message: ie.message };
          continue;
        }
      }

      // 1) 续会话：同一账号 / 工具 / 系统 / 模型 / effort / 消息前缀完全对齐时，用 conversation_id 续轮，
      //    只发新增消息。上游服务端已持有完整前缀（实测 119k 历史续轮 TTFT 1.4s vs 冷开 6s）。
      const hit = hasImages ? undefined : findChatConversation(reqMeta);
      if (hit) {
        const cachedTokens = Math.max(0, (estimateRequestTokens(payload) || 1) - (estimateTokens(hit.deltaText) || 0));
        const r1 = await attempt(slot, e, hit.deltaText, {
          effort,
          conversation: { conversationId: hit.state.conversationId, sectionId: hit.state.sectionId, lastMessageIndex: hit.state.messageIndex },
          localConversationId: hit.state.localConversationId,
        }, attachments, { cached: cachedTokens });
        if (r1.outcome.ok) {
          chatConversations.set(hit.id, nextChatConversation(hit.state, { info: r1.outcome.conversation, messages, now: Date.now() }));
          if (metrics) metrics.reuse = true;
          console.error(`[doubao-proxy] 200 chat(reuse ${hit.deltaText.length}字) <- slot${slot.index} (${e.id})`);
          finishOk(r1);
          return true;
        }
        chatConversations.delete(hit.id);
        console.error(`[doubao-proxy] chat 续会话失败，改开新会话：${(r1.outcome.errors || []).join('; ').slice(0, 160)}`);
        if (payload.stream && (streamedReal || sink.started)) { finishStreamError((r1.outcome.errors || []).join('; ')); return true; }
        // 没吐过内容：落到下面冷开新会话（同槽）
      }

      // 2) 冷开新会话：完整压平提示词（工具静态段在消息前；按预算裁剪旧历史）
      const prompt = anthropicToDoubaoPrompt(payload, { maxChars: chatBudget });
      const localConversationId = `cli-${crypto.randomBytes(8).toString('hex')}`;
      const r2 = await attempt(slot, e, prompt, { effort, localConversationId }, attachments);
      if (r2.outcome.ok) {
        const info = r2.outcome.conversation;
        if (!hasImages && info && info.conversationId) {
          const id = `conv_${crypto.randomBytes(6).toString('hex')}`;
          const base = newChatConversation({ id, accountKey, tools: payload.tools || [], system: payload.system, modelId: String(e.id), effort, localConversationId, messages, now: Date.now() });
          chatConversations.set(id, nextChatConversation(base, { info, messages, now: Date.now() }));
          pruneChatConversations();
        }
        console.error(`[doubao-proxy] 200 chat <- slot${slot.index} (${e.id}) at ${Date.now()}`);
        finishOk(r2);
        return true;
      }
      chatTried.push(`slot${slot.index}: ${(r2.outcome.errors || []).join('; ').slice(0, 120)}`);
      if (payload.stream && (streamedReal || sink.started)) { finishStreamError((r2.outcome.errors || []).join('; ')); return true; }
    } finally {
      lease.release();
    }
  }

  if (clientGone) { if (metrics) metrics.ok = false; return true; }
  if (fallback) return false; // 直连失败不写响应，交给 ACP 兜底
  if (preferred) { try { if (!res.headersSent) res.setHeader('x-doubao-account', preferred); } catch {} }
  if (metrics) metrics.ok = false;
  const imgCode = metrics?.imageError?.code;
  const imgMsg = metrics?.imageError?.message;
  sink.error(502, {
    type: 'upstream_error',
    message: imgMsg && chatTried.length === 0 ? imgMsg : (chatTried.length ? `所有豆包账号都失败: ${chatTried.join(' | ')}` : 'doubao error'),
    ...(imgCode ? { code: imgCode } : {}),
  });
  return true;
}

/** 直连扫码登录（direct-auth）：GET /login/start?slot=1 返回二维码 data URL；/login/poll 轮询；/login/status 查状态 */
async function handleLogin(req, res, url) {
  const slotIdx = Number(url.searchParams.get('slot') || '1');
  const slot = slots[Math.max(0, Math.min(SLOT_COUNT - 1, slotIdx - 1))];
  if (!slot) return json(res, 404, { error: 'invalid slot' });
  if (url.pathname === '/login/start') {
    try {
      const r = await slot.auth.startLogin();
      return json(res, 200, { slot: slot.index, loginId: r.loginId, qrDataUrl: r.qrDataUrl, expiresAt: r.expiresAt, status: r.status, message: r.message });
    } catch (e) { return json(res, 500, { error: String(e?.message || e) }); }
  }
  if (url.pathname === '/login/poll') {
    const loginId = url.searchParams.get('loginId');
    const r = await slot.auth.pollLogin(loginId);
    return json(res, 200, r);
  }
  if (url.pathname === '/login/status') {
    const s = slot.auth.status();
    return json(res, 200, { slot: slot.index, ...s });
  }
  // 风控二次验证（2046 MFA）：登录会话存在某个 slot 的内存里，不知道是哪个就逐个试，命中的那个会成功
  if (url.pathname === '/login/send-code') {
    const loginId = url.searchParams.get('loginId') || '';
    let last = null;
    for (const s of slots) {
      try { const r = await s.auth.sendLoginCode(loginId); return json(res, 200, { ok: true, ...r }); }
      catch (e) { last = e; }
    }
    return json(res, 400, { ok: false, error: String(last?.message || '发送验证码失败') });
  }
  if (url.pathname === '/login/verify-code') {
    const loginId = url.searchParams.get('loginId') || '';
    const code = url.searchParams.get('code') || '';
    let last = null;
    for (const s of slots) {
      try { const r = await s.auth.verifyLoginCode(loginId, code); return json(res, 200, { ok: true, ...r }); }
      catch (e) { last = e; }
    }
    return json(res, 400, { ok: false, error: String(last?.message || '验证码校验失败') });
  }
  return json(res, 404, { error: 'not found' });
}

/** 管理状态：各账号槽登录情况 */
async function handleAdminStatus(req, res) {
  const out = slots.map((s) => { const st = s.auth.status(); return { slot: s.index, loggedIn: st.loggedIn, source: st.source, models: s.models ? s.models.length : 0 }; });
  json(res, 200, { listen: cfg.listen, slots: out });
}

/** 模型列表：聚合所有已缓存槽目录（不强制打上游）；全空时才回源一次。 */
async function currentModelList() {
  let entries = slots.map((slot) => ({ slot: slot.index, models: slot.models || [] }));
  if (!entries.some((e) => e.models.length > 0)) {
    const slot = await pickSlot();
    const models = await ensureModels(slot);
    entries = [{ slot: slot.index, models }];
  }
  return modelListPayload(mergeCatalog(entries));
}

async function handleModels(req, res) {
  json(res, 200, await currentModelList());
}

/** OpenAI 兼容的按 id 取单个模型；需要鉴权（沿用 authOk）。 */
async function handleModelRetrieve(req, res, rawModelId) {
  if (!requireOpenAIAuth(req, res)) return;
  let modelId;
  try { modelId = decodeURIComponent(rawModelId); }
  catch { return json(res, 400, openaiErrorBody({ message: 'invalid model id', type: 'invalid_request_error', param: 'model', code: 'invalid_request' })); }
  const payload = await currentModelList();
  const model = payload.data.find((m) => m.id === modelId || m.display_name === modelId);
  if (!model) {
    return json(res, 404, protocolErrorBody('openai-chat', 404, { message: `model not found: ${modelId}`, type: 'invalid_request_error', code: 'model_not_found', param: 'model' }));
  }
  json(res, 200, model);
}

/** 多账号模型目录合并视图；?refresh=1 强制刷新已登录槽的目录缓存。 */
async function handleAdminModels(req, res, url) {
  const force = url.searchParams.get('refresh') === '1';
  const entries = [];
  for (const slot of slots) {
    let models = slot.models || [];
    try {
      if (force && await slot.auth.resolveCookie()) models = await ensureModels(slot, true);
    } catch { /* 单槽刷新失败不影响其它槽 */ }
    entries.push({ slot: slot.index, models });
  }
  json(res, 200, { ...mergeCatalog(entries), generatedAt: new Date().toISOString() });
}

/** GET /admin/quota[?slot=N]：逐槽汇总官方额度窗口（单槽失败不影响其它槽）。 */
async function handleAdminQuota(req, res, url) {
  // 未提供 slot → 全部槽；提供了但非 1..SLOT_COUNT 的整数 → 400 invalid slot
  const rawSlot = url.searchParams.get('slot');
  let only = null;
  if (rawSlot !== null) {
    if (!/^\d+$/.test(rawSlot)) return json(res, 400, { error: 'invalid slot' });
    only = Number(rawSlot);
    if (!Number.isInteger(only) || only < 1 || only > SLOT_COUNT) return json(res, 400, { error: 'invalid slot' });
  }
  const list = only === null ? slots : slots.filter((s) => s.index === only);
  if (only !== null && list.length === 0) return json(res, 400, { error: 'invalid slot' });
  const out = await Promise.all(list.map(async (slot) => {
    let cookie = '';
    try { cookie = await slot.auth.resolveCookie(); } catch { cookie = ''; }
    if (!cookie) return { slot: slot.index, loggedIn: false, ok: false, windows: [], code: 'not_logged_in', error: '未登录' };
    try {
      const view = await fetchQuotaView({
        cookie, baseUrl: DIRECT_BASE_URL, query: buildQueryParams(slot.auth.deviceParams()).toString(), timeoutMs: quotaTimeoutMs,
      });
      return { slot: slot.index, loggedIn: true, ok: true, windows: view.windows, source: view.source, updatedAt: view.updatedAt };
    } catch (e) {
      return { slot: slot.index, loggedIn: true, ok: false, windows: [], code: e?.code || 'quota_upstream_error', error: String(e?.message || e).slice(0, 200) };
    }
  }));
  lastBenefits.quota = { generatedAt: new Date().toISOString(), slots: out };
  return json(res, 200, lastBenefits.quota);
}

/** POST /admin/checkin：包装 checkin.mjs，返回官方回查状态；超时/失败分类映射 HTTP 状态。 */
async function handleAdminCheckin(req, res) {
  let body = {};
  const raw = (await readBody(req)).toString('utf8').trim();
  if (raw) {
    try { body = JSON.parse(raw); } catch { return json(res, 400, { ok: false, code: 'invalid_json', error: 'invalid json' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res, 400, { ok: false, code: 'invalid_json', error: 'invalid json' });
  }
  const result = await checkinService.runCheckin({ dryRun: body.dryRun === true });
  lastBenefits.checkin = { at: result.at || new Date().toISOString(), result };
  if (result.code === 'checkin_timeout') return json(res, 504, result);
  if (result.code === 'checkin_failed' || result.code === 'checkin_invalid_output') return json(res, 502, result);
  return json(res, 200, result);
}

const ACCOUNT_INFO_TTL_MS = 60 * 60 * 1000;
const accountInfoCache = new Map(); // slotIndex -> { hash, at, info, inflight }

function cookieFingerprint(cookie) {
  return crypto.createHash('sha256').update(String(cookie || '')).digest('hex').slice(0, 16);
}

async function resolveSlotAccountInfo(slotIndex, cookie, { refresh = false } = {}) {
  if (!cookie) return null;
  const hash = cookieFingerprint(cookie);
  const hit = accountInfoCache.get(slotIndex);
  if (!refresh && hit && hit.hash === hash && Date.now() - hit.at < ACCOUNT_INFO_TTL_MS && hit.info !== undefined) {
    return hit.info;
  }
  if (!refresh && hit && hit.hash === hash && hit.inflight) {
    return hit.inflight;
  }
  const inflight = fetchDoubaoAccountInfo({ cookie, timeoutMs: 8000 })
    .then((info) => {
      const prev = accountInfoCache.get(slotIndex);
      const nextInfo = info || (prev && prev.hash === hash ? prev.info : null);
      accountInfoCache.set(slotIndex, { hash, at: Date.now(), info: nextInfo, inflight: null });
      return nextInfo;
    })
    .catch(() => {
      const prev = accountInfoCache.get(slotIndex);
      const nextInfo = prev && prev.hash === hash ? prev.info : null;
      accountInfoCache.set(slotIndex, { hash, at: Date.now(), info: nextInfo, inflight: null });
      return nextInfo;
    });
  accountInfoCache.set(slotIndex, { hash, at: hit?.at || 0, info: hit?.hash === hash ? hit.info : undefined, inflight });
  return inflight;
}

function classifySlotStatus(loggedIn, remaining, error) {
  if (!loggedIn) return 'offline';
  if (typeof remaining === 'number' && Number.isFinite(remaining) && !error) return 'online';
  const msg = String(error || '');
  if (/2046|二次验证|身份验证|验证|风控|captcha|verify/i.test(msg)) return 'needs_verification';
  if (/401|403|未登录|过期|expire|login|session/i.test(msg)) return 'expired';
  return 'offline';
}

async function handleBalances(req, res, url) {
  const rawSlot = url?.searchParams?.get('slot');
  const refresh = url?.searchParams?.get('refresh') === '1';
  let targetSlots = slots;
  if (rawSlot !== null && rawSlot !== undefined && rawSlot !== '') {
    const idx = Number(rawSlot);
    if (!Number.isInteger(idx) || idx < 1 || idx > SLOT_COUNT) {
      return json(res, 400, { error: 'invalid slot' });
    }
    targetSlots = slots.filter((s) => s.index === idx);
  }
  const out = await Promise.all(targetSlots.map(async (slot) => {
    try {
      const cookie = await slot.auth.resolveCookie();
      if (!cookie) {
        accountInfoCache.delete(slot.index);
        return {
          slot: slot.index, loggedIn: false, remaining: null,
          accountName: null, mobile: null, userId: null,
          status: 'offline', error: '未登录',
        };
      }
      const [creditRes, info] = await Promise.all([
        fetchDoubaoCredit({ cookie, timeoutMs: 8000 })
          .then((amount) => ({ ok: true, amount }))
          .catch((e) => ({ ok: false, error: String(e?.message || e).slice(0, 120) })),
        resolveSlotAccountInfo(slot.index, cookie, { refresh }),
      ]);
      const accountName = info?.screenName || info?.mobile || null;
      const mobile = info?.mobile || null;
      const userId = info?.userId || null;
      if (creditRes.ok) {
        return {
          slot: slot.index, loggedIn: true, remaining: creditRes.amount, unit: '积分',
          accountName, mobile, userId, status: 'online',
        };
      }
      return {
        slot: slot.index, loggedIn: true, remaining: null,
        accountName, mobile, userId,
        status: classifySlotStatus(true, null, creditRes.error),
        error: creditRes.error,
      };
    } catch (e) {
      const err = String(e?.message || e).slice(0, 120);
      return {
        slot: slot.index, loggedIn: true, remaining: null,
        accountName: null, mobile: null, userId: null,
        status: classifySlotStatus(true, null, err),
        error: err,
      };
    }
  }));
  json(res, 200, { slots: out });
}

/** 豆包 CLI（ACP 通道）官方可执行文件路径 */
function doubaoCliExe() {
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe');
  return 'doubao';
}

/** ACP 多账号状态（给 /admin/accounts 看） */
async function handleAdminAccounts(req, res) {
  const { defaultLoggedIn, accounts } = await listAdminCliAccounts(SLOT_COUNT);
  json(res, 200, {
    cliInstalled: acpEnabled,
    cliPath: acpEnabled ? cliExePath : '',
    defaultLoggedIn,
    accounts,
  });
}

function parseSlotParam(url) {
  const n = Number(url.searchParams.get('slot') || '1');
  if (!Number.isInteger(n) || n < 1) return 1;
  return Math.min(SLOT_COUNT, n);
}

/** 启动某 slot 的豆包 CLI 扫码登录，返回二维码 data URL */
async function handleCliLoginStart(req, res, url) {
  const slot = parseSlotParam(url);
  try {
    const p0 = readProfile(slot);
    if (p0.loggedIn) return json(res, 200, { ok: true, slot, loggedIn: true, userId: p0.userId, qrDataUrl: null, message: '已登录' });
    const r = startCliLogin(slot, doubaoCliExe());
    const qrPath = r.qrPath || (await waitQrPath(slot, 15000));
    if (!qrPath) {
      const p = readProfile(slot);
      return json(res, 200, { ok: true, slot, loggedIn: p.loggedIn, userId: p.userId, qrDataUrl: null, message: p.loggedIn ? '已登录' : '未获取到二维码（CLI 登录进程可能没起来）' });
    }
    let qrDataUrl = null;
    try { qrDataUrl = 'data:image/png;base64,' + fs.readFileSync(qrPath).toString('base64'); } catch {}
    const p = readProfile(slot);
    return json(res, 200, { ok: true, slot, loggedIn: p.loggedIn, userId: p.userId, qrDataUrl, qrPath });
  } catch (e) {
    return json(res, 500, { ok: false, slot, error: String(e?.message || e) });
  }
}

/** 查某 slot 的 CLI 登录状态；登录成功后把还在跑的 login 进程收掉 */
function handleCliLoginStatus(req, res, url) {
  const slot = parseSlotParam(url);
  const p = readProfile(slot);
  const running = loginInProgress(slot);
  if (p.loggedIn && running) cancelCliLogin(slot);
  json(res, 200, { ok: true, slot, loggedIn: p.loggedIn, userId: p.userId, running });
}

const server = http.createServer(async (req, res) => {
  // 客户端中途断开时 res.write 会抛 ERR_STREAM_DESTROYED / EPIPE；不监听会变成未捕获异常打崩进程。
  res.on('error', () => { /* 连接已断开，后续写入的错误忽略 */ });
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname === '/v1/messages' && req.method === 'POST') return await handleMessages(req, res);
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') return await handleChatCompletions(req, res);
    if (url.pathname === '/v1/responses' && req.method === 'POST') return await handleResponses(req, res);
    if (url.pathname === '/v1/responses/compact' && req.method === 'POST') return await handleResponsesCompact(req, res);
    if (url.pathname.startsWith('/v1/responses/')) return await handleResponsesResource(req, res, url);
    if (url.pathname === '/v1/models' && req.method === 'GET') return await handleModels(req, res);
    if (url.pathname.startsWith('/v1/models/') && req.method === 'GET') return await handleModelRetrieve(req, res, url.pathname.slice('/v1/models/'.length));
    if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
      let cp = null; try { cp = JSON.parse((await readBody(req)).toString('utf8')); } catch {}
      const ctText = cp ? (anthropicToAcpPrompt(cp) + JSON.stringify(cp.tools || [])) : '';
      return json(res, 200, { input_tokens: Math.max(1, estimateTokens(ctText)) });
    }
    if (url.pathname.startsWith('/login/') && !url.pathname.startsWith('/login/cli')) return await handleLogin(req, res, url);
    // /admin/* 需要 apiKey（pool 的 /ui-data 与 checkin.py 会带 x-api-key 调用）
    if (url.pathname.startsWith('/admin/')) {
      if (!authOk(req)) return json(res, 401, { error: 'invalid doubao api key' });
      if (url.pathname === '/admin/status') return await handleAdminStatus(req, res);
      if (url.pathname === '/admin/balances') return await handleBalances(req, res, url);
      if (url.pathname === '/admin/usage' && req.method === 'GET') return json(res, 200, usageLog.summary({ days: Number(url.searchParams.get('days') || 7) }));
      if (url.pathname === '/admin/models' && req.method === 'GET') return await handleAdminModels(req, res, url);
      if (url.pathname === '/admin/quota' && req.method === 'GET') return await handleAdminQuota(req, res, url);
      if (url.pathname === '/admin/checkin' && req.method === 'POST') return await handleAdminCheckin(req, res);
      if (url.pathname === '/admin/benefits' && req.method === 'GET') {
        if (!(cfg.benefits && cfg.benefits.enabled === true)) return json(res, 404, { error: 'not found' });
        return json(res, 200, { enabled: true, quota: lastBenefits.quota, checkin: lastBenefits.checkin });
      }
      if (url.pathname === '/admin/accounts') return await handleAdminAccounts(req, res);
      if (url.pathname === '/admin/logout' && req.method === 'POST') {
        const slotIdx = Number(url.searchParams.get('slot') || '1');
        const slot = slots[Math.max(0, Math.min(SLOT_COUNT - 1, slotIdx - 1))];
        if (!slot) return json(res, 404, { error: 'invalid slot' });
        await slot.auth.logout();
        accountInfoCache.delete(slot.index);
        return json(res, 200, { ok: true, slot: slot.index });
      }
      return json(res, 404, { error: 'not found' });
    }
    if (url.pathname === '/login/cli' && req.method === 'GET') {
      const slot = parseSlotParam(url);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(cliLoginPage(slot)); return;
    }
    if (url.pathname === '/login/cli/start') return await handleCliLoginStart(req, res, url);
    if (url.pathname === '/login/cli/status') return handleCliLoginStatus(req, res, url);
    if (url.pathname === '/login/cli/cancel') { const slot = parseSlotParam(url); cancelCliLogin(slot); return json(res, 200, { ok: true, slot }); }
    if (url.pathname === '/health') return json(res, 200, { ok: true, slots: slots.length });
    json(res, 404, { error: 'not found' });
  } catch (e) {
    // SSE 已开始响应后 headersSent=true，再调 writeHead 会抛 ERR_HTTP_HEADERS_SENT 打崩进程：这里只收尾。
    try {
      if (res.headersSent) { res.end(); } else { json(res, 500, { type: 'error', error: { type: 'api_error', message: String(e?.message || e) } }); }
    } catch { /* 响应已不可写 */ }
  }
});

const [host, portStr] = String(cfg.listen || '127.0.0.1:8791').split(':');
server.listen(Number(portStr), host, () => {
  console.log(`[doubao-proxy] 已启动 http://${host}:${portStr} (${SLOT_COUNT} 个账号槽)`);
  console.log(`[doubao-proxy] 登录: 浏览器打开 http://${host}:${portStr}/login/start?slot=1 扫码`);
});

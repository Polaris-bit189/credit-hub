#!/usr/bin/env node
/**
 * credit-hub 统一额度池网关（入口 / 路由层，业务逻辑在 ./lib 下）
 *
 * 作用：把多个上游（GINKA 免费时段 / WorkBuddy 多账号 / 豆包直连反代）
 * 聚合成一个 Anthropic 兼容接口 http://127.0.0.1:8799 ，并支持：
 *   - 按时间窗口自动切换（如 GINKA free 仅 08:30-23:00 可用）
 *   - 按健康状态自动故障转移（上游失败/限流 → 冷却 → 换下一个）
 *   - 统一改模型：改 config.json，或 POST /admin/model
 *
 * 分层：
 *   lib/config.mjs     配置读写（mtime 缓存 + 原子写 + 校验）
 *   lib/health.mjs     Provider 冷却 / 计数 / 最近错误
 *   lib/failover.mjs   链路规划与错误分类（纯函数）
 *   lib/upstream.mjs   上游调用（超时 + 客户端断开传播 + 流透传）
 *   lib/daily-mark.mjs 当日耗尽标记（GINKA free 等）
 *   lib/http-util.mjs  JSON 响应 / 读请求体 / 鉴权
 *   lib/ui-data.mjs    管理页数据聚合（带 TTL 缓存）
 *
 * 端点：
 *   POST /v1/messages             Anthropic Messages（Claude Code 用）
 *   POST /v1/messages/count_tokens  本地估算
 *   GET  /v1/models              模型列表（各 route 名）
 *   GET  /admin/status           当前链路状态、窗口、冷却
 *   GET  /admin/metrics          Provider 运行时计数（成功/失败/最近错误/延迟）
 *   POST /admin/model            统一改模型或链路，见文件末尾注释
 *
 * 无依赖：只用 Node 内置模块。
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccountAdd } from './lib/account-add.mjs';
import { createConfigStore } from './lib/config.mjs';
import { createHealth, COOLDOWN_SECONDS } from './lib/health.mjs';
import { createDailyMark } from './lib/daily-mark.mjs';
import { planAttempts, skipReason, classifyUpstreamError, isExhaustible, isExhaustedError, inWindow } from './lib/failover.mjs';
import { upstreamHeaders, sendUpstream, readErrorDetail, pipeUpstreamResponse } from './lib/upstream.mjs';
import { json, readBody, authorized, maskKey } from './lib/http-util.mjs';
import { createLogger } from './lib/logger.mjs';
import { createUiService } from './lib/ui-data.mjs';
import { estimateRequestTokens } from './lib/tokens.mjs';
import { createContextLimits } from './lib/context-limits.mjs';
import { conversationKey, createStickiness } from './lib/stickiness.mjs';
import { createAccountPool } from './lib/accounts.mjs';
import { anthropicToOpenAI, openAIToAnthropic, relayOpenAIStream } from './lib/openai-adapter.mjs';
import { createSelfcheck } from './lib/selfcheck.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = process.env.CREDIT_HUB_CONFIG || path.join(__dirname, 'config.json');
// 数据目录（日志 / state）：默认源码目录；测试或隔离部署可用 CREDIT_HUB_DATA 指到别处（不污染生产日志与状态）
const DATA_DIR = process.env.CREDIT_HUB_DATA || __dirname;
const ERRORS_LOG = path.join(DATA_DIR, 'logs', 'pool-errors.log');

const DEFAULT_TIMEOUTS = { headersMs: 600000, idleMs: 300000 };

const store = createConfigStore(CONFIG_PATH);
const health = createHealth();
const ginkaMark = createDailyMark(path.join(DATA_DIR, 'state', 'ginka-mark.json'));
// 运行时学到的各 provider 上下文上限（too_long 后记 5 分钟，用来提前跳过装不下的上游）
const contextLimits = createContextLimits();
// 会话粘性：conversation key → { provider, account }（TTL 30 分钟）
const stickiness = createStickiness();
// 多账号池（minimax / loomy）：按余额选号、账号级失败换号、token 刷新
const accountPool = createAccountPool({ dataDir: DATA_DIR });

function nowMs() { return Date.now(); }

// 异步批量写 + 2MB 轮转（pool-errors.log / pool-errors.log.1 / .2）
const errorLog = createLogger(ERRORS_LOG, { maxBytes: 2 * 1024 * 1024, keep: 2 });
const accessLog = createLogger(path.join(DATA_DIR, 'logs', 'pool-access.log'), { maxBytes: 4 * 1024 * 1024, keep: 2 });

function logError(line) {
  console.error(line);
  errorLog.write(new Date().toISOString() + ' ' + line);
}

function timeoutsOf(cfg) {
  return { ...DEFAULT_TIMEOUTS, ...(cfg.timeouts || {}) };
}

/** 链路判断需要的运行时上下文（时钟、冷却、当日耗尽标记） */
function skipCtx(now = new Date()) {
  return {
    now,
    cooldownUntil: (provider) => health.cooldownUntil(provider),
    isExhausted: () => ginkaMark.isMarked(now.getTime()),
  };
}

function upstreamUrl(pv, suffix) {
  return String(pv.baseUrl).replace(/\/+$/, '') + suffix;
}

/** OpenAI 兼容上游的默认 chat 路径：baseUrl 已带 /v1 或 /v3 时只拼 /chat/completions */
function openaiChatPath(baseUrl) {
  const b = String(baseUrl || '').replace(/\/+$/, '');
  return /\/v\d+$/.test(b) ? '/chat/completions' : '/v1/chat/completions';
}

/** 给 /admin/status、/ui-data 用：每个 route 下每个条目的当前状态 */
function describeRoutes(cfg) {
  const ctx = skipCtx();
  const routes = {};
  for (const [name, route] of Object.entries(cfg.routes || {})) {
    routes[name] = (route.chain || []).map((e) => {
      const pv = cfg.providers?.[e.provider] || {};
      return {
        provider: e.provider,
        model: e.model || pv.model || null,
        window: e.window || null,
        windowActive: e.window ? inWindow(e.window, ctx.now) : true,
        hasKey: !!pv.apiKey,
        cooldownUntil: health.cooldownUntil(e.provider),
        contextLimit: contextLimits.limitOf(e.provider),
        skip: skipReason(cfg, e, ctx),
      };
    });
  }
  return routes;
}

let selfcheck = null;
const ui = createUiService({
  getCfg: () => store.load(),
  describeRoutes,
  isGinkaExhausted: () => ginkaMark.isMarked(),
  stateDir: path.join(DATA_DIR, 'state'),
  getSelfcheck: () => (selfcheck ? { latest: selfcheck.latest(), due: selfcheck.due('08:30') } : null),
});

// 管理页「添加账号」弹窗的后端（契约见 docs/account-add-api.md）
const accountAdd = createAccountAdd({
  dataDir: DATA_DIR,
  getCfg: () => store.load(),
  saveCfg: (draft) => store.save(draft),
  onChanged: () => { accountPool.reset(); ui.clearCache(); },
});

/** /admin/account/<action>：路径 → accountAdd 上的处理函数；请求体非法才回 400，业务失败一律 200 + ok:false */
const ACCOUNT_ACTIONS = {
  remove: (b) => accountAdd.remove(b),
  'ginka/key': (b) => accountAdd.ginkaKey(b),
  'paid/save': (b) => accountAdd.paidSave(b),
  'minimax/start': () => accountAdd.minimaxStart(),
  'minimax/poll': (b) => accountAdd.minimaxPoll(b),
  'loomy/sms/send': (b) => accountAdd.loomySmsSend(b),
  'loomy/sms/login': (b) => accountAdd.loomySmsLogin(b),
  'loomy/wechat/start': () => accountAdd.loomyWechatStart(),
  'loomy/wechat/complete': (b) => accountAdd.loomyWechatComplete(b),
  'doubao/start': (b) => accountAdd.doubaoStart(b),
  'doubao/poll': (b) => accountAdd.doubaoPoll(b),
  'doubao/sms/send': (b) => accountAdd.doubaoSmsSend(b),
  'doubao/sms/verify': (b) => accountAdd.doubaoSmsVerify(b),
  'workbuddy/start': () => accountAdd.workbuddyStart(),
  'workbuddy/poll': (b) => accountAdd.workbuddyPoll(b),
};

async function handleAdminAccountPost(req, res, action) {
  const fn = ACCOUNT_ACTIONS[action];
  if (!fn) return json(res, 404, { ok: false, error: `未知的账号操作 ${action}` });
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); }
  catch { return json(res, 400, { ok: false, error: 'invalid json' }); }
  try {
    const r = await fn(body && typeof body === 'object' ? body : {});
    return json(res, 200, r);
  } catch (e) {
    const msg = String(e?.message || e);
    logError(`[account] ${action} 失败: ${msg}`);
    return json(res, 200, { ok: false, error: msg });
  }
}

// 每日自检（每天 08:30 后全量体检一次；结果落盘 state/selfcheck-YYYY-MM-DD.json，管理页可看）
// 自修钩子：检查完对可自动修复的问题动手（清过期冷却 / 验真并清误标耗尽 / 重跑签到 / 刷新临期 token / 拉起本机下游）
const selfcheckRepairers = {
  resetCooldown: repairResetCooldown,
  clearExhausted: repairClearExhausted,
  runCheckin: repairRunCheckin,
  refreshTokens: repairRefreshTokens,
  restartDownstream: repairRestartDownstream,
};
selfcheck = createSelfcheck({
  getCfg: () => store.load(),
  describeRoutes,
  stateDir: path.join(DATA_DIR, 'state'),
  collectUiData: () => ui.data(),
  probeProvider,
  repairers: selfcheckRepairers,
});

// ---------------------------------------------------------------------------
// 自检探活：给单个 provider 发一次 max_tokens=1 的最小请求。
// 不写 health（不冷却、不计失败次数），自检只报告事实，不改变运行时状态。
// ---------------------------------------------------------------------------
const PROBE_TIMEOUT_MS = 20000;

/** provider 在当天链路里是否整体被跳过（当日耗尽 / 窗口外）：是的话探活没意义，直接标 skip */
function skippedToday(cfg, name) {
  const ctx = skipCtx();
  let seen = false;
  let reason = '';
  for (const route of Object.values(cfg.routes || {})) {
    for (const e of route.chain || []) {
      if (e.provider !== name) continue;
      seen = true;
      const r = skipReason(cfg, e, ctx);
      if (!r || !['exhausted', 'outside_window'].includes(r)) return '';
      reason = r;
    }
  }
  return seen ? reason : '';
}

async function probeProvider(name, opts = {}) {
  const cfg = store.load();
  const pvRaw = cfg.providers?.[name];
  if (!pvRaw) return { ok: false, status: 0, detail: 'provider 不存在' };
  // 测试连通性时允许临时覆盖 baseUrl / apiKey / model（不落盘）
  const pv = opts.override ? { ...pvRaw, ...opts.override } : pvRaw;
  // 占位兜底槽（placeholder）没填 key：按跳过处理（不是故障）
  if (pv.placeholder && !pv.apiKey && !pv.accountsKind && !opts.ignoreSkip) return { ok: true, skipped: true, detail: '占位未填（placeholder），未探测' };
  // opts.ignoreSkip：自修验真 / 测试连通性时绕过 skip 判定（当日耗尽标记 / 窗口外）真打一次上游
  const skip = opts.ignoreSkip ? '' : skippedToday(cfg, name);
  if (skip) return { ok: true, skipped: true, detail: skip === 'exhausted' ? '当日已耗尽，未探测' : '不在可用时段，未探测' };

  const started = nowMs();
  // 待探活的凭据列表：多账号 provider 逐个号试（和真实路由一致——某个号 429/402 不代表整个 provider 不可用），
  // 单 key provider 只有一条。
  const creds = [];
  if (pv.accountsKind) {
    try {
      const res = await accountPool.candidates(name, pv, {
        preferredKey: '',
        isCooled: (k) => health.accountCooldownUntil(name, k) != null,
      });
      const cands = res ? res.list : null;
      if (cands && cands.length) {
        for (const c of cands) {
          try {
            const t = await accountPool.ensureFreshToken(name, c);
            if (t) creds.push({ token: t, label: String(c.label || c.key || '').slice(0, 24) });
          } catch {}
        }
        if (!creds.length) return { ok: false, status: 0, detail: '账号 refresh 均失败', ms: nowMs() - started };
      } else {
        const z = res?.skipped?.zeroCredit || [];
        const why = !res ? '账号文件里没有可用账号'
          : z.length ? `账号积分归零，已跳过（zero_credit: ${z.join(', ')}）`
          : '账号全部冷却中';
        return { ok: false, status: 0, detail: why, ms: nowMs() - started };
      }
    } catch (e) {
      return { ok: false, status: 0, detail: '取账号失败: ' + String(e?.message || e).slice(0, 120), ms: nowMs() - started };
    }
  } else if (pv.apiKey) {
    creds.push({ token: pv.apiKey, label: '' });
  }
  if (!creds.length) return { ok: false, status: 0, detail: '没有可用凭据', ms: nowMs() - started };

  const isOpenAI = pv.type === 'openai';
  // 模型名通常写在 route.chain[].model 而不是 providers.<name>.model，探活要复用链路里真实的模型名，
  // 否则会拿占位名 'probe' 去打上游被拒（实测 ginka_free 报 model_not_found）。
  let model = pv.model || '';
  if (!model) {
    for (const route of Object.values(cfg.routes || {})) {
      const hit = (route.chain || []).find((e) => e.provider === name && e.model);
      if (hit) { model = hit.model; break; }
    }
  }
  const body = { model: model || 'probe', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };
  const errs = [];
  for (const { token, label } of creds) {
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(new Error('probe_timeout')); } catch {} }, PROBE_TIMEOUT_MS);
    try {
      const sent = isOpenAI
        ? await sendUpstream({
            url: upstreamUrl(pv, pv.path || openaiChatPath(pv.baseUrl)),
            headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token, ...(pv.extraHeaders || {}) },
            payload: anthropicToOpenAI(body, body.model),
            clientSignal: ctl.signal,
            headersTimeoutMs: PROBE_TIMEOUT_MS,
          })
        : await sendUpstream({
            url: upstreamUrl(pv, '/v1/messages'),
            headers: upstreamHeaders({ headers: {} }, token, null, pv.accountHeader || 'x-doubao-account'),
            payload: body,
            clientSignal: ctl.signal,
            headersTimeoutMs: PROBE_TIMEOUT_MS,
          });
      const r = sent.response;
      const ok = r.ok;
      const detail = ok ? '' : await readErrorDetail(r, 300);
      sent.detach();
      try { await r.body?.cancel?.(); } catch {}
      if (ok) return { ok: true, status: r.status, ms: nowMs() - started };
      errs.push((label ? `[${label}] ` : '') + `HTTP ${r.status} ${String(detail).slice(0, 100)}`);
    } catch (e) {
      errs.push((label ? `[${label}] ` : '') + String(e?.message || e).slice(0, 100));
    } finally { clearTimeout(timer); }
  }
  return { ok: false, status: 0, detail: errs.join(' | ').slice(0, 300), ms: nowMs() - started };
}

// ---------------------------------------------------------------------------
// /v1/messages：路由 → 按链路依次尝试 → 失败冷却换下一个 → 成功透传（流式或非流式）
// ---------------------------------------------------------------------------
async function handleMessages(req, res, cfg) {
  if (!authorized(cfg, req)) {
    return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid pool api key' } });
  }
  let raw;
  try { raw = await readBody(req); }
  catch (e) { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid body: ' + e.message } }); }
  let payload;
  try { payload = JSON.parse(raw.toString('utf8')); }
  catch { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid json body' } }); }

  const requested = String(payload.model || '');
  const routeName = cfg.routes?.[requested] ? requested : cfg.defaultRoute;
  const route = cfg.routes?.[routeName];
  if (!route) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `unknown route ${routeName}` } });

  // 客户端断开 → abort 上游请求（不再白跑、不再继续扣额度）
  const clientAbort = new AbortController();
  const onResClose = () => { if (!res.writableEnded) clientAbort.abort(new Error('client_closed')); };
  res.on('close', onResClose);

  const tried = [];
  const logLine = [];
  const estimate = estimateRequestTokens(payload);
  const planCtx = { ...skipCtx(), estimateTokens: estimate, contextLimit: (p) => contextLimits.limitOf(p) };
  const plan = planAttempts(cfg, routeName, planCtx);
  // 会话粘性：同一对话优先沿用上次成功的 provider + 账号
  const ck = conversationKey(req, payload);
  const sticky = stickiness.get(ck);
  // 粘性只影响「账号提示」，不改变 provider 的优先顺序：链路顺序就是优先级（如 ginka → loomy → minimax）。
  // 之前这里会把上次成功的 provider 提到最前——结果 minimax 一快就永远粘着它，loomy 再也不会被选中。
  let stickyForProvider = !!(sticky && sticky.provider);
  let stickyAcct = sticky && sticky.account ? sticky.account : '';
  if (plan.usedFallback || plan.attempts.length === 0) {
    for (const s of plan.hardSkipped) tried.push(`${s.provider}: skip(${s.reason})`);
  }
  // 没有任何可试条目，且其中有条目是被「估算 token 超过上下文上限」挡掉的：直接回 400 让客户端压缩。
  // 其余硬跳过可能是 exhausted/outside_window（如 GINKA 免费时段已耗尽），压缩之后才有可能落到可用条目上；
  // 这种情况回 502 会被客户端当临时故障重试，不会触发压缩。
  if (plan.attempts.length === 0 && plan.hardSkipped.some((s) => s.reason === 'context_limited')) {
    const msg = `prompt is too long: estimate ${estimate} tokens exceeds upstream context limit`;
    logError(`[pool] toollong ${routeName} ${msg}`);
    res.removeListener('close', onResClose);
    return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: msg } });
  }

  const timeouts = timeoutsOf(cfg);
  let tooLongDetail = null;
  for (const entry of plan.attempts) {
    if (clientAbort.signal.aborted || res.destroyed) break;
    const pv = cfg.providers[entry.provider];
    const body = { ...payload, model: entry.model || pv.model || payload.model };
    const isOpenAI = pv.type === 'openai';
    const accountHeader = pv.accountHeader || 'x-doubao-account';

    // 多账号池（minimax / loomy 配了 accountsKind）：按余额挑号 + 账号级失败换下一个号。
    // candidates === null 表示没账号文件/没有效 token → 回落原有的单 key 路径。
    let candidates = null;
    let skippedInfo = null;
    if (pv.accountsKind) {
      const res = await accountPool.candidates(entry.provider, pv, {
        preferredKey: stickyForProvider && entry.provider === sticky.provider && stickyAcct ? stickyAcct : '',
        isCooled: (k) => health.accountCooldownUntil(entry.provider, k) != null,
      });
      candidates = res ? res.list : null;
      skippedInfo = res ? res.skipped : null;
    }
    if (candidates && candidates.length === 0) {
      // 积分归零的号在选号阶段就打了 zero_credit 标签直接跳过，不再白跑一次 402
      const z = skippedInfo?.zeroCredit || [];
      const tag = z.length ? `zero_credit(${z.join(',')})` : 'no_account';
      tried.push(`${entry.provider}: ${tag}`);
      logLine.push(`${entry.provider} ${tag}`);
      continue;
    }
    const multi = !!(candidates && candidates.length);
    const accountAttempts = multi ? candidates : [{ key: null, token: null }];

    // 外层「条目」的失败标记：所有候选号都失败后才让外层进入下一个 provider；
    // network 错误按原有语义罚整个 provider 并进入下一个 provider。
    let entryDone = false;
    for (const att of accountAttempts) {
      if (entryDone || clientAbort.signal.aborted || res.destroyed) break;
      const acct = multi ? att : null;
      let token = multi ? att.token : pv.apiKey;
      if (multi) {
        // minimax token 临期/过期时先刷新；失败只罚该号并换下一个
        try { token = await accountPool.ensureFreshToken(entry.provider, acct); }
        catch (e) {
          health.markAccountFail(entry.provider, acct.key, { seconds: COOLDOWN_SECONDS.auth });
          if (sticky && sticky.provider === entry.provider && sticky.account === acct.key) stickiness.set(ck, entry.provider, '');
          tried.push(`${entry.provider}#${acct.key}: token refresh failed ${String(e?.message || e).slice(0, 80)}`);
          logLine.push(`${entry.provider}#${acct.key} refresh_fail(${String(e?.message || e).slice(0, 80)})`);
          continue;
        }
      }

      let retried401 = false;
      for (;;) {
        if (clientAbort.signal.aborted || res.destroyed) break;
        const started = nowMs();
        let sent;
        try {
          sent = isOpenAI
            ? await sendUpstream({
                url: upstreamUrl(pv, pv.path || openaiChatPath(pv.baseUrl)),
                headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token, ...(pv.extraHeaders || {}) },
                payload: anthropicToOpenAI(body, body.model),
                clientSignal: clientAbort.signal,
                headersTimeoutMs: timeouts.headersMs,
              })
            : await sendUpstream({
                url: upstreamUrl(pv, '/v1/messages'),
                headers: upstreamHeaders(req, token, multi ? null : (stickyForProvider && entry.provider === sticky.provider && stickyAcct ? stickyAcct : null), accountHeader),
                payload: body,
                clientSignal: clientAbort.signal,
                headersTimeoutMs: timeouts.headersMs,
              });
        } catch (err) {
          if (clientAbort.signal.aborted) break;
          health.markFail(entry.provider, { seconds: COOLDOWN_SECONDS.network, kind: 'network', message: err.message });
          tried.push(`${entry.provider}: net_err ${err.message}`);
          logLine.push(`${entry.provider} net_err(${err.message})`);
          entryDone = true;
          break;
        }

        const upstream = sent.response;

        // 上游报错 → 换下一个（流开始前判断）
        if (!upstream.ok) {
          const detail = await readErrorDetail(upstream, 2000);
          sent.detach();
          if (clientAbort.signal.aborted) break;

          const cls = classifyUpstreamError(upstream.status, detail, upstream.headers.get('retry-after'));
          // 上下文超长：先不冷却、继续试链上下一个 provider（不同上游窗口不同，换一家可能装得下）；
          // 链上都装不下时，在循环结束后回 Anthropic 400（含 "prompt is too long"，客户端会压缩后重试）。
          if (cls.action === 'too_long') {
            contextLimits.observe(entry.provider, cls.limit, estimate);
            tooLongDetail = detail;
            const tag = multi ? `${entry.provider}#${acct.key}` : entry.provider;
            tried.push(`${tag}: too_long`);
            logLine.push(`${tag} too_long(est ${estimate})`);
            logError(`[pool] toollong ${tag} ${detail.slice(0, 200)} (est=${estimate} limit=${cls.limit ?? '-'})`);
            entryDone = true; // 账号池下同 provider 的其它号也不用再试，直接换下一个 provider
            break;
          }

          if (multi) {
            // minimax 401 可能是 token 刚过期：强制刷新一次原地重试同一个号
            if (entry.provider === 'minimax' && upstream.status === 401 && !retried401 && acct.raw?.refreshToken) {
              try {
                token = await accountPool.ensureFreshToken(entry.provider, acct, { force: true });
                retried401 = true;
                continue;
              } catch (e) {
                logLine.push(`${entry.provider}#${acct.key} refresh_fail(${String(e?.message || e).slice(0, 80)})`);
              }
            }
            // 账号级失败：只罚该号（指数退避），不冷却整个 provider；解除该会话对它的绑定后换下一个号
            const r = health.markAccountFail(entry.provider, acct.key, { seconds: cls.cooldownSeconds });
            if (sticky && sticky.provider === entry.provider && sticky.account === acct.key) stickiness.set(ck, entry.provider, '');
            logLine.push(`${entry.provider}#${acct.key} HTTP${upstream.status}(acct fail ${r.cooldownSeconds}s)`);
            tried.push(`${entry.provider}#${acct.key}: HTTP ${upstream.status} ${detail.slice(0, 120)}`);
            break;
          }

          const failAcct = upstream.headers.get(accountHeader) || '';
          if (failAcct) {
            // 账号级失败：只罚该账号（指数退避），不冷却整个 provider；并解除这条会话对该账号的绑定
            const r = health.markAccountFail(entry.provider, failAcct, { seconds: cls.cooldownSeconds });
            if (sticky && sticky.provider === entry.provider && sticky.account === failAcct) stickiness.set(ck, entry.provider, '');
            logLine.push(`${entry.provider}#${failAcct} HTTP${upstream.status}(acct fail ${r.cooldownSeconds}s)`);
          } else {
            health.markFail(entry.provider, { seconds: cls.cooldownSeconds, kind: cls.kind, status: upstream.status, message: detail });
            // GINKA free 返回 429 = 全站公共池当日已用完，标记到明天 00:00，期间不再请求
            // 只有真正的「额度用尽」才打当日耗尽标记；并发限流 429（"allows N concurrent"）不是额度用完，
            // 误标会让该上游被整天跳过（实测 GINKA free 被并发限流误杀过一整天）。
            if (upstream.status === 429 && isExhaustible(entry.provider, pv) && isExhaustedError(detail)) ginkaMark.mark();
          }
          tried.push(`${entry.provider}: HTTP ${upstream.status} ${detail.slice(0, 120)}`);
          logLine.push(`${entry.provider} HTTP${upstream.status}(${detail.slice(0, 80)})`);
          break;
        }

        // 成功：清掉冷却 + 透传（流式或非流式）
        const okAcct = multi ? acct.key : (upstream.headers.get(accountHeader) || '');
        const elapsed = nowMs() - started;
        health.markOk(entry.provider, elapsed, okAcct || null);
        if (ck) stickiness.set(ck, entry.provider, okAcct);
        accessLog.write(`${new Date().toISOString()} 200 ${routeName} <- ${entry.provider} (${body.model}) acct=${okAcct || '-'} est=${estimate} ms=${Math.round(elapsed)}`);
        if (clientAbort.signal.aborted || res.destroyed) { sent.detach(); try { await upstream.body?.cancel?.(); } catch {} break; }
        if (isOpenAI) {
          // OpenAI 兼容上游：流式转 SSE 事件；非流式转 Anthropic Message JSON
          if (payload.stream) {
            await relayOpenAIStream(upstream, res, { requestedModel: body.model, inputEstimate: estimate, idleTimeoutMs: timeouts.idleMs, controller: sent.controller });
          } else {
            let data;
            try { data = await upstream.json(); } catch { data = null; }
            const msg = openAIToAnthropic(data || {}, body.model);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify(msg));
          }
          sent.detach();
          res.removeListener('close', onResClose);
          return;
        }
        const ct = upstream.headers.get('content-type') || 'application/json';
        res.writeHead(upstream.status, { 'content-type': ct, 'cache-control': 'no-cache' });
        await pipeUpstreamResponse(upstream, res, { controller: sent.controller, idleTimeoutMs: timeouts.idleMs });
        sent.detach();
        res.removeListener('close', onResClose);
        return;
      }
    }
  }

  res.removeListener('close', onResClose);
  if (clientAbort.signal.aborted) return; // 客户端已走，无需回包

  // 整条链都因上下文超长失败：回 400 让客户端压缩；消息必须以 "prompt is too long" 开头
  if (tooLongDetail != null) {
    const msg = `prompt is too long: ${String(tooLongDetail).slice(0, 200)}`;
    return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: msg } });
  }

  const line = `[pool] 502 ${routeName}: ${logLine.join(' | ') || '(all skipped)'} ${tried.join(' | ')}`;
  logError(line);
  json(res, 502, {
    type: 'error',
    error: { type: 'upstream_error', message: `所有上游都不可用: ${tried.join(' | ')}` },
    tried,
  });
}

async function handleModels(req, res, cfg) {
  if (!authorized(cfg, req)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid pool api key' } });
  const data = [];
  for (const [name, route] of Object.entries(cfg.routes || {})) {
    data.push({ id: name, object: 'model', display_name: `额度池 · ${route.description || name}`, created: 0, owned_by: 'credit-hub' });
  }
  json(res, 200, { object: 'list', data, has_more: false, first_id: data[0]?.id || null, last_id: data.at(-1)?.id || null });
}

async function handleAdminStatus(req, res, cfg) {
  json(res, 200, { listen: cfg.listen, defaultRoute: cfg.defaultRoute, routes: describeRoutes(cfg) });
}

async function handleAdminMetrics(req, res) {
  json(res, 200, { at: new Date().toISOString(), providers: health.snapshot(), contextLimits: contextLimits.snapshot(), stickiness: { size: stickiness.size }, accounts: accountPool.snapshot() });
}

/** 统一改模型：见文件底部用法 */
async function handleAdminModel(req, res, cfg) {
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'invalid json' }); }
  const { route, provider, model, chain, apiKey } = body;
  const draft = structuredClone(cfg);

  if (apiKey !== undefined && provider) {
    if (!draft.providers?.[provider]) return json(res, 404, { error: `unknown provider ${provider}` });
    draft.providers[provider].apiKey = String(apiKey);
    store.save(draft);
    return json(res, 200, { ok: true, updated: `providers.${provider}.apiKey` });
  }
  if (provider && model) {
    if (!draft.providers?.[provider]) return json(res, 404, { error: `unknown provider ${provider}` });
    draft.providers[provider].model = String(model);
    for (const r of Object.values(draft.routes || {})) {
      for (const e of r.chain || []) if (e.provider === provider) e.model = String(model);
    }
    store.save(draft);
    ui.clearCache(); // 模型/账号缓存立即失效，下一次 /ui-data 取最新配置
    return json(res, 200, { ok: true, updated: `provider ${provider} -> ${model}` });
  }
  if (route && chain) {
    if (!draft.routes?.[route]) return json(res, 404, { error: `unknown route ${route}` });
    draft.routes[route].chain = chain;
    store.save(draft);
    ui.clearCache();
    return json(res, 200, { ok: true, updated: `route ${route} chain` });
  }
  return json(res, 400, { error: '用法: {provider,model} 或 {provider,apiKey} 或 {route,chain}' });
}

async function handleAdminGinkaMark(req, res) {
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'invalid json' }); }
  if (body && body.exhausted === true) ginkaMark.mark();
  else if (body && body.exhausted === false) ginkaMark.clear();
  json(res, 200, { ok: true, exhaustedToday: ginkaMark.isMarked() });
}

async function handleUiData(req, res) {
  json(res, 200, await ui.data());
}

/** 手动触发签到：跑 checkin.py（Windows 下用 python） */
async function handleAdminCheckin(req, res) {
  try {
    const { execFile } = await import('node:child_process');
    const script = path.join(__dirname, 'checkin.py');
    execFile('python', [script], { cwd: __dirname, timeout: 120000 }, (err, stdout, stderr) => {
      ui.clearCache();
      json(res, 200, { ok: !err, stdout: String(stdout || '').slice(0, 2000), stderr: String(stderr || '').slice(0, 500) });
    });
  } catch (e) { json(res, 500, { ok: false, error: String(e?.message || e) }); }
}

/** 取 origin 级 /v1/models 地址（DeepSeek 在 /v1/models，GINKA 在 /v1/models；/anthropic/v1/models 是 404） */
function modelsUrlFor(baseUrl) {
  try {
    const u = new URL(baseUrl);
    return u.origin + '/v1/models';
  } catch { return ''; }
}

/** 拉上游模型目录：兼容 OpenAI 风格 {data:[...]} 与 {models:[...]} */
async function listModels(pv) {
  const url = modelsUrlFor(pv.baseUrl);
  if (!url) return { ok: false, detail: 'baseUrl 不合法（需要 http(s)://host…）' };
  const ctl = new AbortController();
  const timer = setTimeout(() => { try { ctl.abort(new Error('models_timeout')); } catch {} }, PROBE_TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: { 'x-api-key': pv.apiKey, authorization: 'Bearer ' + pv.apiKey, 'anthropic-version': '2023-06-01', 'user-agent': 'claude-cli/2.0.0 (external, cli)' },
      signal: ctl.signal,
    });
    if (!r.ok) {
      const d = await r.text().catch(() => '');
      return { ok: false, status: r.status, detail: `HTTP ${r.status} ${String(d).slice(0, 200)}` };
    }
    const j = await r.json();
    const arr = Array.isArray(j?.data) ? j.data : (Array.isArray(j?.models) ? j.models : []);
    const models = arr.map((m) => ({ id: String(m?.id || ''), display_name: String(m?.display_name || m?.name || m?.id || '') })).filter((m) => m.id);
    return { ok: true, models };
  } catch (e) {
    return { ok: false, detail: String(e?.message || e).slice(0, 200) };
  } finally { clearTimeout(timer); }
}

/** 付费兜底槽（placeholder provider）管理：保存 / 测试连通性 / 拉取模型列表（页面用） */
async function handleAdminApikey(req, res, cfg) {
  let body;
  try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'invalid json' }); }
  const provider = String(body.provider || '');
  const pv = cfg.providers?.[provider];
  if (!pv || !pv.placeholder) return json(res, 404, { error: `unknown placeholder provider ${provider}` });
  const action = String(body.action || 'save');
  const candidate = {
    baseUrl: String(body.baseUrl ?? pv.baseUrl ?? '').trim(),
    apiKey: String(body.apiKey || '').trim() || pv.apiKey || '',
    model: String(body.model ?? pv.model ?? '').trim(),
  };
  if (action === 'save') {
    if (!candidate.apiKey) return json(res, 400, { ok: false, error: 'apiKey 不能为空' });
    if (!candidate.baseUrl) return json(res, 400, { ok: false, error: 'baseUrl 不能为空' });
    if (!candidate.model) return json(res, 400, { ok: false, error: 'model 不能为空' });
    const draft = structuredClone(cfg);
    draft.providers[provider].baseUrl = candidate.baseUrl;
    draft.providers[provider].apiKey = candidate.apiKey;
    draft.providers[provider].model = candidate.model;
    store.save(draft);
    ui.clearCache();
    return json(res, 200, { ok: true, provider, baseUrl: candidate.baseUrl, model: candidate.model, hasKey: true, keyMask: maskKey(candidate.apiKey) });
  }
  if (action === 'test') {
    if (!candidate.baseUrl || !candidate.apiKey || !candidate.model) {
      return json(res, 400, { ok: false, detail: 'baseUrl / apiKey / model 都要填才能测试' });
    }
    const r = await probeProvider(provider, { override: candidate, ignoreSkip: true });
    return json(res, 200, { ok: !!(r.ok && !r.skipped), status: r.status || 0, ms: r.ms || 0, detail: r.detail || '' });
  }
  if (action === 'models') {
    if (!candidate.baseUrl || !candidate.apiKey) return json(res, 400, { ok: false, detail: 'baseUrl 和 apiKey 都要填才能拉取模型' });
    return json(res, 200, await listModels(candidate));
  }
  return json(res, 400, { error: 'action 只能是 save / test / models' });
}

async function handleAdminConfig(req, res, cfg) {
  json(res, 200, {
    listen: cfg.listen,
    defaultRoute: cfg.defaultRoute,
    routes: cfg.routes,
    providers: Object.fromEntries(Object.entries(cfg.providers || {}).map(([k, v]) => [k, { baseUrl: v.baseUrl, model: v.model || null, hasKey: !!v.apiKey }])),
  });
}

async function handleCountTokens(req, res) {
  const raw = await readBody(req);
  const text = raw.toString('utf8');
  // 粗略估算：CJK 按 1 token，其余按 4 字符 1 token
  let cjk = 0, other = 0;
  for (const ch of text) (ch.codePointAt(0) >= 0x2e80 ? cjk++ : other++);
  json(res, 200, { input_tokens: Math.max(1, cjk + Math.ceil(other / 4)) });
}

/** 管理页静态资源：页面拆成 web/index.html + web/styles.css + web/app.js 三件（不再把 HTML 塞进 JS 模板字符串）
 *  不把 poolApiKey 嵌入页面：未鉴权的 GET /ui 不能泄露密钥，页面从 URL 的 ?key= 读取并存 localStorage */
const WEB_DIR = path.join(__dirname, 'web');
const WEB_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };
function serveWebFile(res, name) {
  const file = path.join(WEB_DIR, name);
  let buf;
  try { buf = fs.readFileSync(file); } catch { return json(res, 404, { error: 'not found' }); }
  res.writeHead(200, { 'content-type': WEB_TYPES[path.extname(name)] || 'application/octet-stream', 'cache-control': 'no-cache' });
  res.end(buf);
}

const server = http.createServer(async (req, res) => {
  let cfg;
  try { cfg = store.load(); } catch (e) { return json(res, 500, { error: 'config load failed: ' + e.message }); }
  const url = new URL(req.url, 'http://localhost');
  try {
    // 管理面鉴权：/admin/* 与 /ui-data 只认配置里的 poolApiKey（/v1/* 各自内部再鉴权）
    if ((url.pathname.startsWith('/admin/') || url.pathname === '/ui-data') && !authorized(cfg, req)) {
      return json(res, 401, { error: 'invalid pool api key' });
    }
    if (url.pathname === '/v1/messages' && req.method === 'POST') return await handleMessages(req, res, cfg);
    if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') return await handleCountTokens(req, res, cfg);
    if (url.pathname === '/v1/models' && req.method === 'GET') return await handleModels(req, res, cfg);
    if (url.pathname === '/admin/status' && req.method === 'GET') return await handleAdminStatus(req, res, cfg);
    if (url.pathname === '/admin/metrics' && req.method === 'GET') return await handleAdminMetrics(req, res);
    if (url.pathname === '/admin/model' && req.method === 'POST') return await handleAdminModel(req, res, cfg);
    if (url.pathname === '/admin/config' && req.method === 'GET') return await handleAdminConfig(req, res, cfg);
    if (url.pathname === '/admin/apikey' && req.method === 'POST') return await handleAdminApikey(req, res, cfg);
    if (url.pathname === '/admin/ginka-mark' && req.method === 'POST') return await handleAdminGinkaMark(req, res);
    if (url.pathname === '/admin/reset-cooldown' && req.method === 'POST') { health.reset(); contextLimits.reset(); stickiness.clear(); accountPool.reset(); return json(res, 200, { ok: true, cleared: true }); }
    if (url.pathname === '/ui-data' && req.method === 'GET') return await handleUiData(req, res);
    if (url.pathname === '/admin/checkin' && req.method === 'POST') return await handleAdminCheckin(req, res);
    if (url.pathname === '/admin/selfcheck' && req.method === 'GET') return json(res, 200, { latest: selfcheck.latest(), due: selfcheck.due('08:30') });
    if (url.pathname === '/admin/account/list' && req.method === 'GET') return json(res, 200, await accountAdd.list());
    if (url.pathname.startsWith('/admin/account/') && req.method === 'POST') return await handleAdminAccountPost(req, res, url.pathname.slice('/admin/account/'.length));
    if (url.pathname === '/admin/selfcheck' && req.method === 'POST') {
      let body = {};
      try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch {}
      const report = await selfcheck.run({ reason: 'manual', probe: body.probe !== false, repair: body.repair !== false });
      ui.clearCache();
      return json(res, 200, report);
    }
    if (url.pathname === '/ui' || url.pathname === '/') return serveWebFile(res, 'index.html');
    if (url.pathname === '/ui/styles.css' && req.method === 'GET') return serveWebFile(res, 'styles.css');
    if (url.pathname === '/ui/app.js' && req.method === 'GET') return serveWebFile(res, 'app.js');
    if (url.pathname === '/health') return json(res, 200, { ok: true, ts: nowMs() });
    json(res, 404, { error: 'not found' });
  } catch (e) {
    try { if (!res.headersSent) json(res, 500, { type: 'error', error: { type: 'api_error', message: String(e?.message || e) } }); else res.end(); } catch {}
  }
});

// 优雅退出：退出前把队列里的日志刷盘，避免最后几行访问日志丢掉
function shutdown() {
  try {
    server.close(() => {
      Promise.allSettled([accessLog.flush(), errorLog.flush()]).finally(() => process.exit(0));
    });
  } catch { process.exit(0); }
  setTimeout(() => process.exit(0), 2000).unref();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, shutdown);

function listen(cfg) {
  const [host, portStr] = String(cfg.listen || '127.0.0.1:8799').split(':');
  server.listen(Number(portStr), host, () => {
    console.log(`[credit-hub] 额度池已启动 http://${host}:${portStr}`);
    console.log(`[credit-hub] Claude Code 接入: ANTHROPIC_BASE_URL=http://${host}:${portStr}  ANTHROPIC_API_KEY=***（见 config.json poolApiKey）`);
    console.log(`[credit-hub] 管理页面: http://${host}:${portStr}/ui`);
    console.log(`[credit-hub] 当前链路: ${(cfg.routes?.[cfg.defaultRoute]?.chain || []).map(e => e.provider + '(' + (e.model || '') + ')').join(' → ')}`);
  });
}

// 每天 08:30（北京时间）切 GINKA 窗口后：先跑签到（checkin.py，按额度升序签到并写 checkin-YYYY-MM-DD.json），
// 再做一次全量自检（lib/selfcheck.mjs：配置 / 路由 / 下游 / 账号 / 上游探活），结果落盘 state/selfcheck-YYYY-MM-DD.json。
// 「该不该跑」以 state 下当天有没有结果文件判定，所以进程 08:30 没开机、当天晚些才起来也会自动补跑一次。
let scheduledRunning = false;
function runPy(script) {
  return new Promise((resolve) => {
    import('node:child_process').then(({ execFile }) => {
      execFile('python', [path.join(__dirname, script)], { cwd: __dirname, timeout: 180000 }, (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '').slice(0, 4000) });
      });
    }).catch(() => resolve({ ok: false, stdout: '' }));
  });
}
async function runScheduledSelfcheck(reason = 'schedule') {
  if (scheduledRunning) return null;
  scheduledRunning = true;
  try {
    ginkaMark.clear(); // 新的一天：清掉昨日耗尽标记，重新探测 GINKA
    const ci = await runPy('checkin.py');
    logError('[selfcheck] checkin ' + (ci.ok ? 'ok' : 'failed'));
    const report = await selfcheck.run({ reason });
    const rep = report.repairs || [];
    logError(`[selfcheck] ${report.day} ${report.ok ? 'OK' : 'FAIL'} ${JSON.stringify(report.summary)}` + (rep.length ? ` repairs ${rep.filter((r) => r.ok).length}/${rep.length}` : ''));
    return report;
  } catch (e) {
    logError('[selfcheck] error ' + (e?.message || e));
    return null;
  } finally { scheduledRunning = false; }
}
// 半分钟粒度轮询：当天还没自检过且已过 08:30 就触发（补跑最多延迟 30 秒）
function maybeSelfcheck() {
  try {
    if (selfcheck.due('08:30')) void runScheduledSelfcheck('schedule');
  } catch {}
}

// ---------------------------------------------------------------------------
// 自检自修（repairers）：只做有明确修复手段的事；修不了的（缺凭据 / 上游持续报错等）留给报告
// ---------------------------------------------------------------------------
// 可自动重新拉起的本机下游代理（与开机自启 watchdog 的映射一致）
const DOWNSTREAM_RESTART = {
  'http://127.0.0.1:3088': { cwd: path.join(__dirname, 'workbuddy-api-proxy'), script: 'src/index.js' },
  'http://127.0.0.1:8791': { cwd: path.join(__dirname, 'doubao-proxy'), script: 'server.mjs' },
};

async function repairResetCooldown(provider) {
  const cleared = health.clearCooldown(provider);
  if (cleared) logError('[selfcheck-repair] 清除 provider 级冷却: ' + provider);
  return { ok: cleared, detail: cleared ? '探活已通过，清除冷却与连续失败计数' : '不在冷却中' };
}

async function repairClearExhausted(provider) {
  // 绕过当日耗尽标记真探活一次：通了说明是误标（例如并发限流 429 被当成了额度用尽）
  const r = await probeProvider(provider, { ignoreSkip: true });
  if (r?.ok && !r.skipped) {
    ginkaMark.clear();
    logError('[selfcheck-repair] 清除当日耗尽标记（探活通过）: ' + provider);
    return { ok: true, detail: `探活通过（HTTP ${r.status}），已清除当日耗尽标记` };
  }
  return { ok: false, detail: '探活仍失败，保留耗尽标记: ' + String(r?.detail || '').slice(0, 120) };
}

async function repairRunCheckin() {
  const ci = await runPy('checkin.py');
  ui.clearCache();
  if (ci.ok) logError('[selfcheck-repair] 重跑签到成功');
  return { ok: ci.ok, detail: ci.ok ? '已重跑 checkin.py' : 'checkin.py 运行失败' };
}

async function repairRefreshTokens() {
  const refreshed = await refreshMinimaxTokens({ marginMs: 60 * 60 * 1000 });
  ui.clearCache();
  return refreshed.length
    ? { ok: true, detail: `已刷新 ${refreshed.length} 个号: ${refreshed.join(', ')}` }
    : { ok: false, detail: '没有可刷新的临期账号' };
}

async function repairRestartDownstream(origin) {
  const spec = DOWNSTREAM_RESTART[origin];
  if (!spec) return { ok: false, detail: '不支持自动拉起: ' + origin };
  const scriptPath = path.join(spec.cwd, spec.script);
  if (!fs.existsSync(scriptPath)) return { ok: false, detail: '脚本不存在: ' + scriptPath };
  const { spawn } = await import('node:child_process');
  const logFile = path.join(spec.cwd, 'selfcheck-restart.log');
  // 与 watchdog 同一套拉起方式；这里只拉一次，然后轮询 /health 等它就绪
  const cmd = `cd /d "${spec.cwd}" && node "${spec.script}" >> "${logFile}" 2>&1`;
  const child = spawn('cmd.exe', ['/c', cmd], { detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
  logError('[selfcheck-repair] 尝试拉起下游 ' + origin);
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, 3000);
      try {
        const r = await fetch(origin + '/health', { signal: ctl.signal });
        if (r.ok) return { ok: true, detail: '已重新拉起，/health 200' };
      } finally { clearTimeout(timer); }
    } catch {}
  }
  return { ok: false, detail: '已尝试拉起，但 12 秒内 /health 仍未就绪' };
}

// MiniMax accessToken 约 12h 过期：每 30 分钟经账号池刷新所有临期(<30min)号的 token 并原子写回 state/minimax-accounts.json。
// 选哪个号由账号池按余额决定（见 /v1/messages），这里不再把某个号的 token 回写 config.providers.minimax.apiKey（它只作账号文件不可用时的兜底）。
async function refreshMinimaxTokens() {
  try {
    const cfg2 = store.load();
    const pv = cfg2.providers?.minimax;
    if (!pv || (pv.accountsKind || 'minimax') !== 'minimax') return;
    accountPool.register('minimax', { accountsKind: pv.accountsKind || 'minimax', accountsFile: pv.accountsFile });
    const refreshed = await accountPool.refreshExpiring('minimax');
    for (const k of refreshed) logError('[minimax-refresh] ' + k + ' refreshed');
  } catch (e) { try { logError('[minimax-refresh] error ' + (e?.message || e)); } catch {} }
}
setInterval(() => { void refreshMinimaxTokens(); }, 30 * 60 * 1000);
void refreshMinimaxTokens();

setInterval(maybeSelfcheck, 30000);
maybeSelfcheck();

try {
  listen(store.load());
} catch (e) {
  console.error('[credit-hub] 启动失败:', e.message);
  process.exit(1);
}

/* 统一改模型的用法（curl）：
 *  更改某 provider 的模型（同时更新所有 route 里用到它的条目）：
 *    curl -X POST http://127.0.0.1:8799/admin/model -H "content-type: application/json" -d "{\"provider\":\"workbuddy\",\"model\":\"glm-5.3\"}"
 *  更换某 provider 的 API Key：
 *    curl -X POST http://127.0.0.1:8799/admin/model -H "content-type: application/json" -d "{\"provider\":\"ginka_free\",\"apiKey\":\"sk-xxx\"}"
 *  整条替换 route 的链路：
 *    curl -X POST http://127.0.0.1:8799/admin/model -H "content-type: application/json" -d "{\"route\":\"pool-main\",\"chain\":[{\"provider\":\"workbuddy\",\"model\":\"deepseek-v4.1-flash\"},{\"provider\":\"ginka_paid\",\"model\":\"deepseek-v4.1-flash-1214\"}]}"
 */
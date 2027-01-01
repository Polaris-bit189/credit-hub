/**
 * credit-hub 应用工厂：网关的全部运行时状态与请求处理都收在 createPoolApp() 里。
 * pool.mjs 只剩薄入口（读环境变量 → 建 app → 监听端口 / 优雅退出），测试或嵌入部署也可以直接建 app。
 *
 * 运行状态（每次 createPoolApp 各自独立，不再有模块级单例）：
 *   store          配置读写（mtime 缓存 + 原子写 + 校验）
 *   health         Provider / 账号冷却、计数、最近错误
 *   ginkaMark      当日耗尽标记
 *   contextLimits  运行时学到的上下文上限
 *   stickiness     会话粘性
 *   accountPool    多账号池（minimax / loomy）
 *   ui / accountAdd / selfcheck  管理页数据、添加账号、自检
 */
import fs from 'node:fs';
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAccountAdd } from './account-add.mjs';
import { createConfigStore } from './config.mjs';
import { applyConfigAction, actionFromLegacyBody, ConfigActionError } from './config-actions.mjs';
import { createHealth, COOLDOWN_SECONDS } from './health.mjs';
import { createDailyMark } from './daily-mark.mjs';
import { planAttempts, skipReason, classifyUpstreamError, isExhaustible, isExhaustedError, retries401OnRefresh, inWindow } from './failover.mjs';
import { sendUpstream, readErrorDetail, pipeUpstreamResponse } from './upstream.mjs';
import { json, readBody, authorized, matchedApiKey, maskKey } from './http-util.mjs';
import { createLogger } from './logger.mjs';
import { createUiService } from './ui-data.mjs';
import { estimateRequestTokens, estimateTokens } from './tokens.mjs';
import { createContextLimits } from './context-limits.mjs';
import { conversationKey, createStickiness } from './stickiness.mjs';
import { createAccountPool } from './accounts.mjs';
import { openAIToAnthropic, relayOpenAIStream, openAIToAnthropicRequest } from './openai-adapter.mjs';
import { createSelfcheck } from './selfcheck.mjs';
import { runHostChecks } from './selfcheck-host.mjs';
import { createRepairStore } from './repair-store.mjs';
import { createRepairWorker } from './repair-worker.mjs';
import { readRecentErrors, collectSecrets } from './repair-planner.mjs';
import { buildProviderRequest, isOpenAIProvider } from './provider-call.mjs';
import { resolveRoute, isAdminPath } from './dispatch.mjs';
import { resolveModelRoute, listModelEntries, filterEntriesByCapability, filterEntriesByStrength, filterEntriesByMaxPrice } from './model-routing.mjs';
import { isPanelName, panelMembers, panelMergeModel, panelReviewEnabled, buildMergePrompt, formatPanelAnswer, extractTextFromAnthropicMessage, anonymizeAnswers, buildReviewPrompt } from './panel.mjs';
import { groupEntries, routeFromGroup } from './model-groups.mjs';
import { createMessageDispatcher } from './message-dispatch.mjs';
import { createUsageStore } from './usage.mjs';
import { createCreditBalanceTracker, applyCreditEstimates, rangeMsFromSummaryRange } from './credit-balances.mjs';

const DEFAULT_TIMEOUTS = { headersMs: 600000, idleMs: 300000 };
// 自检探活：给单个 provider 发一次 max_tokens=1 的最小请求，不写 health（不冷却、不计失败次数）
const PROBE_TIMEOUT_MS = 20000;

// 管理页静态资源：页面拆成 web/index.html + web/styles.css + web/app.js 三件（不再把 HTML 塞进 JS 模板字符串）
// 不把 poolApiKey 嵌入页面：未鉴权的 GET /ui 不能泄露密钥，页面从 URL 的 ?key= 读取并存 localStorage
const WEB_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8' };

/**
 * @param {{configPath?:string, dataDir?:string, rootDir?:string, creditFetchImpl?:Function}} [opts]
 *   configPath 默认 process.env.CREDIT_HUB_CONFIG || <root>/config.json
 *   dataDir    默认 process.env.CREDIT_HUB_DATA || <root>（日志 / state 落这里）
 *   rootDir    源码根目录（checkin.py / web / 下游代理脚本相对它定位）
 *   creditFetchImpl 可选：余额快照采集用的 fetch 实现（测试注入假实现）
 */
export function createPoolApp({ configPath, dataDir, rootDir, creditFetchImpl } = {}) {
  const ROOT = rootDir || path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const CONFIG_PATH = configPath || process.env.CREDIT_HUB_CONFIG || path.join(ROOT, 'config.json');
  // 数据目录（日志 / state）：默认源码目录；测试或隔离部署可用 CREDIT_HUB_DATA 指到别处（不污染生产日志与状态）
  const DATA_DIR = dataDir || process.env.CREDIT_HUB_DATA || ROOT;
  const ERRORS_LOG = path.join(DATA_DIR, 'logs', 'pool-errors.log');

  const store = createConfigStore(CONFIG_PATH);
  // 用法用量账本：<DATA_DIR>/usage/usage-YYYY-MM-DD.jsonl，按北京时间分天，默认保留 90 天（config.usage.retentionDays 可调）
  const usageStore = createUsageStore({
    dataDir: DATA_DIR,
    retentionDays: (() => { try { return store.load()?.usage?.retentionDays; } catch { return undefined; } })(),
  });
  // 余额快照估算（豆包 / Loomy / MiniMax）：后台定时只读采集，账本在 <DATA_DIR>/usage/credit-balance-*.jsonl
  const creditBalances = createCreditBalanceTracker({
    dataDir: DATA_DIR,
    getCfg: () => store.load(),
    ...(creditFetchImpl ? { fetchImpl: creditFetchImpl } : {}),
    retentionDays: (() => { try { return store.load()?.usage?.retentionDays; } catch { return undefined; } })(),
  });
  const health = createHealth();
  const ginkaMark = createDailyMark(path.join(DATA_DIR, 'state', 'ginka-mark.json'));
  // 运行时学到的各 provider 上下文上限（too_long 后记 5 分钟，用来提前跳过装不下的上游）
  const contextLimits = createContextLimits();
  // 会话粘性：conversation key → { provider, account }（TTL 30 分钟）
  const stickiness = createStickiness();
  // 多账号池（minimax / loomy）：按余额选号、账号级失败换号、token 刷新
  const accountPool = createAccountPool({ dataDir: DATA_DIR });
  // 运行时计数（方向 D）：换号次数 / 换号救回次数（进程内累计，重启清零）
  const runtimeStats = { switches: 0, rescued: 0 };

  function nowMs() { return Date.now(); }

  // 内部请求令牌：自检端到端探测 / 后续的 LLM 自修会 loopback 打自己的 /v1/messages。
  // 带这个头的请求走真实路由，但所有会改运行时状态（health 冷却/计数、粘性、上下文上限、当日耗尽标记）的副作用全部置空，
  // 否则探针失败会冷却上游，制造出它本来要检测的故障。
  const internalToken = crypto.randomBytes(24).toString('hex');
  let internalSeq = 0;
  function isInternalRequest(req) {
    const h = req.headers?.['x-credit-hub-internal'];
    if (!h || typeof h !== 'string') return false;
    const a = Buffer.from(h);
    const b = Buffer.from(internalToken);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  /** 内部请求用：所有副作用是空操作（但它们仍返回调用方需要的形状，避免打乱路由逻辑） */
  const noopEffects = {
    markFail: () => ({ cooldownSeconds: 0 }),
    markAccountFail: () => ({ cooldownSeconds: 0 }),
    markOk: () => {},
    observeLimit: () => {},
    markExhausted: () => {},
    setSticky: () => {},
  };
  const realEffects = {
    markFail: (provider, opts) => health.markFail(provider, opts),
    markAccountFail: (provider, account, opts) => health.markAccountFail(provider, account, opts),
    markOk: (provider, ms, account) => health.markOk(provider, ms, account),
    observeLimit: (provider, limit, estimate) => contextLimits.observe(provider, limit, estimate),
    markExhausted: () => ginkaMark.mark(),
    setSticky: (key, provider, account) => stickiness.set(key, provider, account),
  };


  // 异步批量写 + 2MB 轮转（pool-errors.log / pool-errors.log.1 / .2）
  const errorLog = createLogger(ERRORS_LOG, { maxBytes: 2 * 1024 * 1024, keep: 2 });
  const accessLog = createLogger(path.join(DATA_DIR, 'logs', 'pool-access.log'), { maxBytes: 4 * 1024 * 1024, keep: 2 });

  function logError(line) {
    console.error(line);
    errorLog.write(new Date().toISOString() + ' ' + line);
  }

  const dispatchMessages = createMessageDispatcher({ health, accountPool, stickiness, logError, accessLog, usageStore });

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

  /** 取最新签到时间（用于自修 run_checkin 的 6 小时防重复） */
  function loadLatestCheckin() {
    try {
      const dir = path.join(DATA_DIR, 'state');
      const files = fs.readdirSync(dir).filter((f) => f.startsWith('checkin-')).sort();
      if (!files.length) return null;
      return JSON.parse(fs.readFileSync(path.join(dir, files.at(-1)), 'utf8'));
    } catch { return null; }
  }

  let selfcheck = null;
  const ui = createUiService({
    getCfg: () => store.load(),
    describeRoutes,
    isGinkaExhausted: () => ginkaMark.isMarked(),
    stateDir: path.join(DATA_DIR, 'state'),
    getSelfcheck: () => (selfcheck ? { latest: selfcheck.latest(), due: selfcheck.due('08:30'), repair: repairWorker ? repairWorker.status() : null } : null),
    getCheckinAt: () => { try { const ck = loadLatestCheckin(); return ck?.at || null; } catch { return null; } },
    usageToday: () => { try { return usageStore.summary({ days: 1 }).totals; } catch { return null; } },
  });

  // 配置每被写入（save / update）就统一失效：管理页缓存清掉，账号池余额缓存重置。
  // 这样各个 handler 只要改配置就会走到这里，不会再漏掉某一处。
  store.onChange(() => {
    try { ui.clearCache(); } catch {}
    try { accountPool.reset(); } catch {}
  });

  // 管理页「添加账号」弹窗的后端（契约见 docs/account-add-api.md）
  const accountAdd = createAccountAdd({
    dataDir: DATA_DIR,
    getCfg: () => store.load(),
    saveCfg: (draft) => store.save(draft),
    // 账号文件（state/*.json）变动不走 store.save / store.onChange，所以这里仍需手动失效一次
    onChanged: () => { accountPool.reset(); ui.clearCache(); },
  });

  /** /admin/account/<action>：路径 → accountAdd 上的处理函数；请求体非法才回 400，业务失败一律 200 + ok:false */
  const ACCOUNT_ACTIONS = {
    remove: (b) => accountAdd.remove(b),
    'ginka/key': (b) => accountAdd.ginkaKey(b),
    'ginka/clear': () => accountAdd.ginkaClear(),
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
    'doubao/cli/start': (b) => accountAdd.doubaoCliStart(b),
    'doubao/cli/status': (b) => accountAdd.doubaoCliStatus(b),
    'doubao/cli/cancel': (b) => accountAdd.doubaoCliCancel(b),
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

  /** 端到端探测：loopback 请求自己的 /v1/messages（内部请求，不写健康状态）；路由不可用时如实标记 |
   *  服务未监听（拿不到地址）→ skip。返回 {ok,status,ms,detail,transient,recoverableToday,code} 或 null（未开始监听）。 */
  async function e2eProbe({ route } = {}) {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return { skip: true, detail: '服务尚未监听，跳过端到端探测' };
    const cfg = store.load();
    const routeName = route || cfg.defaultRoute;
    const base = `http://127.0.0.1:${addr.port}`;
    const started = nowMs();
    const ctl = new AbortController();
    const timeoutMs = Math.max(2000, Number(cfg?.selfcheck?.e2e?.timeoutMs) || 30000);
    const timer = setTimeout(() => { try { ctl.abort(new Error('e2e_timeout')); } catch {} }, timeoutMs);
    try {
      const r = await fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': cfg.poolApiKey || '',
          'x-credit-hub-internal': internalToken,
          'x-credit-hub-mode': 'probe',
        },
        body: JSON.stringify({ model: routeName, max_tokens: 8, stream: false, messages: [{ role: 'user', content: 'ping' }] }),
        signal: ctl.signal,
      });
      const text = await r.text().catch(() => '');
      const ms = nowMs() - started;
      if (r.ok) return { ok: true, status: r.status, ms };
      // 判断这次失败是否「今日可恢复」：看该路由当前的可用性（冷却中/开窗后可能恢复）
      let usability = null;
      try { usability = getRouteUsability(cfg)?.[routeName] || null; } catch {}
      const transient = r.status === 429 || r.status >= 500;
      return {
        ok: false, status: r.status, ms,
        detail: `HTTP ${r.status} ${String(text).slice(0, 160)}`.slice(0, 200),
        transient,
        recoverableToday: !!(usability && usability.recoverableToday),
        code: r.status === 502 ? 'e2e_all_unavailable' : 'e2e_fail',
      };
    } catch (e) {
      return {
        ok: false, status: 0, ms: nowMs() - started,
        detail: String(e?.message || e).slice(0, 200),
        transient: /abort|timeout/i.test(String(e?.message || e)),
        code: 'e2e_error',
      };
    } finally { clearTimeout(timer); }
  }

  /** 每个路由的可用性：usableNow（立刻可用）/ recoverableToday（忽略冷却、今日内可能可用） */
  function getRouteUsability(cfg) {
    const out = {};
    const now = new Date();
    const baseCtx = { ...skipCtx(now) };
    for (const [name, route] of Object.entries(cfg.routes || {})) {
      const chain = route.chain || [];
      let usableNow = 0;
      let recoverableToday = 0;
      for (const e of chain) {
        const r = skipReason(cfg, e, baseCtx);
        if (!r) { usableNow++; recoverableToday++; continue; }
        // 忽略冷却后仍可用 → recoverableToday
        if (r === 'cooldown') {
          const noCooldownCtx = { ...baseCtx, cooldownUntil: () => null };
          if (!skipReason(cfg, e, noCooldownCtx)) recoverableToday++;
        }
      }
      out[name] = { usableNow: usableNow > 0, recoverableToday: recoverableToday > 0 };
    }
    return out;
  }

  /** 下游服务 origin 列表（用于 selfcheck 的 selfOrigins 排除自身监听地址） */
  function selfOriginList(cfg) {
    const addr = server.address();
    if (!addr || typeof addr === 'string') return [];
    return [`http://127.0.0.1:${addr.port}`];
  }

  const selfcheckRepairers = {
    resetCooldown: repairResetCooldown,
    clearAccountCooldowns: repairClearAccountCooldowns,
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
    e2eProbe,
    hostChecks: () => runHostChecks({
      dataDir: DATA_DIR,
      configPath: CONFIG_PATH,
      stateDir: path.join(DATA_DIR, 'state'),
      listen: store.load()?.listen || '',
      heartbeatFile: path.join(DATA_DIR, 'state', 'watchdog.heartbeat.json'),
    }),
    getRouteUsability,
    selfOrigins: selfOriginList,
    repairers: selfcheckRepairers,
  });

  // ---- LLM 自修（M4）：自检之后对残留 major/blocker 故障诊断；状态类自动、配置类需批准 ----
  const repairStore = createRepairStore({ stateDir: path.join(DATA_DIR, 'state'), configPath: CONFIG_PATH });
  const repairWorker = createRepairWorker({
    getCfg: () => store.load(),
    describeRoutes,
    getRouteUsability,
    readErrors: (_, secrets) => readRecentErrors({ dataDir: DATA_DIR, secrets }),
    llmEnv: (report) => {
      const cfg = store.load();
      const addr = server.address();
      const port = addr && typeof addr !== 'string' ? addr.port : 8799;
      const route = report?.verdict ? (cfg?.selfcheck?.repair?.route || cfg?.defaultRoute) : (cfg?.defaultRoute);
      return {
        baseUrl: `http://127.0.0.1:${port}`,
        poolApiKey: cfg.poolApiKey || '',
        internalToken,
        route: cfg.routes?.[route] ? route : cfg.defaultRoute,
      };
    },
    repairStore,
    stateExec: {
      probe: (p, o) => probeProvider(p, o),
      clearCooldown: (p) => repairResetCooldown(p),
      clearAccountCooldowns: (p) => repairClearAccountCooldowns(p),
      clearExhausted: (p) => repairClearExhausted(p),
      runCheckin: () => repairRunCheckin(),
      refreshTokens: () => repairRefreshTokens(),
      restartDownstream: (o) => repairRestartDownstream(o),
      lastCheckinAt: () => { try { return loadLatestCheckin()?.at || null; } catch { return null; } },
    },
    applyCfg: async (cfg, { draft }) => { store.save(draft); return { ok: true, detail: 'config 已写入' }; },
    recheck: async () => [],
    log: (line) => logError(line),
  });

  // ---------------------------------------------------------------------------
  // 自检探活：给单个 provider 发一次 max_tokens=1 的最小请求。
  // 不写 health（不冷却、不计失败次数），自检只报告事实，不改变运行时状态。
  // ---------------------------------------------------------------------------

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
    const timeoutMs = Math.max(1000, Number(opts.timeoutMs) || Number(cfg?.selfcheck?.probe?.timeoutMs) || PROBE_TIMEOUT_MS);
    const errs = [];
    let lastHttp = 0;
    let lastKind = '';
    let lastTransient = false;
    for (const { token, label } of creds) {
      const ctl = new AbortController();
      const timer = setTimeout(() => { try { ctl.abort(new Error('probe_timeout')); } catch {} }, timeoutMs);
      try {
        const spec = buildProviderRequest({ pv, token, body, clientReq: { headers: {} } });
        const sent = await sendUpstream({
          url: spec.url,
          headers: spec.headers,
          payload: spec.payload,
          clientSignal: ctl.signal,
          headersTimeoutMs: timeoutMs,
        });
        const r = sent.response;
        const ok = r.ok;
        const detail = ok ? '' : await readErrorDetail(r, 300);
        sent.detach();
        try { await r.body?.cancel?.(); } catch {}
        if (ok) return { ok: true, status: r.status, ms: nowMs() - started };
        lastHttp = r.status;
        lastKind = r.status === 401 || r.status === 402 || r.status === 403 ? 'auth'
          : r.status === 429 ? 'rate'
          : r.status >= 500 ? 'server'
          : r.status === 404 || /model[^\n]{0,40}(not\s*found|does not exist)/i.test(detail) ? 'not_found'
          : 'client';
        lastTransient = r.status === 429 || r.status >= 500;
        errs.push((label ? `[${label}] ` : '') + `HTTP ${r.status} ${String(detail).slice(0, 100)}`);
      } catch (e) {
        const msg = String(e?.message || e);
        lastKind = /probe_timeout|timed?\s*out/i.test(msg) ? 'timeout' : 'network';
        lastTransient = lastKind === 'timeout';
        errs.push((label ? `[${label}] ` : '') + msg.slice(0, 100));
      } finally { clearTimeout(timer); }
    }
    return {
      ok: false, status: 0, detail: errs.join(' | ').slice(0, 300), ms: nowMs() - started,
      httpStatus: lastHttp, errorKind: lastKind, transient: lastTransient,
    };
  }

  // ---------------------------------------------------------------------------
  // /v1/messages：路由 → 按链路依次尝试 → 失败冷却换下一个 → 成功透传（流式或非流式）
  // ---------------------------------------------------------------------------
  // ---------------------------------------------------------------------------
  // /v1/messages：鉴权 → 读体 → 选路由 → 生成 plan → 交给 dispatcher 逐个尝试上游
  // （链路尝试 / 错误分类 / 冷却 / 账号切换 / 流透传都在 lib/message-dispatch.mjs 里）
  // ---------------------------------------------------------------------------
  async function handleMessages(req, res, cfg) {
    // 内部请求（自检端到端 / LLM 自修）：真实走路由，但所有改运行时状态的副作用置空
    const fx = isInternalRequest(req) ? noopEffects : realEffects;
    const internal = fx === noopEffects;
    if (!authorized(cfg, req)) {
      return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid pool api key' } });
    }
    let raw;
    try { raw = await readBody(req); }
    catch (e) { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid body: ' + e.message } }); }
    let payload;
    try { payload = JSON.parse(raw.toString('utf8')); }
    catch { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid json body' } }); }
    return runMessagesCore(req, res, cfg, payload, { fx, internal, outputFormat: 'anthropic' });
  }

  /** 核心：选路由 → plan → dispatch。outputFormat='anthropic'（/v1/messages）或 'openai'（/v1/chat/completions）。 */
  async function runMessagesCore(req, res, cfg, payload, { fx, internal, outputFormat, panelDepth = 0 }) {
    const requestStartedAt = nowMs();
    const requested = String(payload.model || '');
    // per-key 模型映射：同一个 model 名按 API key 落到不同 route（付费/免费用户各走各的链）
    const apiKey = (() => { try { return matchedApiKey(cfg, req)?.key || ''; } catch { return ''; } })();
    // Panel（多模型互评）：model 名命中 config.panels 或 panel: 前缀 → 并行问各成员 + 可选融合
    if (isPanelName(cfg, requested)) {
      // 深度守卫：成员里再套 panel 最多 2 层（防止 panel 自己引用自己导致无限递归）
      if (panelDepth >= 2) {
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: `panel 嵌套过深: ${requested}` } });
      }
      return runPanel(req, res, cfg, payload, { fx, internal, outputFormat, panelName: requested, panelDepth });
    }
    // key 映射 → route 名 → 逻辑模型组 → 显式别名/通配 → 链上模型名 → defaultRoute
    const resolved = resolveModelRoute(cfg, requested, { apiKey });
    const routeName = resolved.routeName;
    let route = cfg.routes?.[routeName];
    // 逻辑模型组（同模型改道）：用组内条目当临时 route，客户端 model 名保持不变
    if (!route && resolved.matchedBy === 'model-group') {
      const entries = groupEntries(cfg, routeName);
      if (entries.length) route = routeFromGroup(routeName, entries);
    }
    if (!route) return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `unknown route ${routeName}` } });
    // 临时 route（model-group）没有落盘，planAttempts 从 cfg.routes 读不到它 → 用带临时 route 的 cfg 视图
    const planCfg = route && !cfg.routes?.[routeName] ? { ...cfg, routes: { ...cfg.routes, [routeName]: route } } : cfg;

    // 客户端断开 → abort 上游请求（不再白跑、不再继续扣额度）
    const clientAbort = new AbortController();
    const onResClose = () => { if (!res.writableEnded) clientAbort.abort(new Error('client_closed')); };
    res.on('close', onResClose);

    const estimate = estimateRequestTokens(payload);
    // smart 策略用：provider 级剩余额度（账号池 provider 汇总各号余额，单 key provider 无此概念）
    const balanceOf = (name) => {
      try {
        const snap = accountPool.snapshot?.()?.[name];
        if (!snap || !Array.isArray(snap.accounts)) return null;
        const nums = snap.accounts.map((a) => a.balance).filter((b) => typeof b === 'number' && Number.isFinite(b));
        return nums.length ? nums.reduce((a, b) => a + b, 0) : null;
      } catch { return null; }
    };
    const planCtx = { ...skipCtx(), estimateTokens: estimate, contextLimit: (p) => contextLimits.limitOf(p), balance: balanceOf };
    const plan = planAttempts(planCfg, routeName, planCtx);
    // 会话粘性：同一对话优先沿用上次成功的账号
    const ck = conversationKey(req, payload);
    const sticky = stickiness.get(ck) || {};
    const seedTried = [];
    if (plan.usedFallback || plan.attempts.length === 0) {
      for (const s of plan.hardSkipped) seedTried.push(`${s.provider}: skip(${s.reason})`);
    }
    // 没有任何可试条目，且其中有条目是被「估算 token 超过上下文上限」挡掉的：直接回 400 让客户端压缩。
    // 其余硬跳过可能是 exhausted/outside_window（如 GINKA 免费时段已耗尽），压缩之后才有可能落到可用条目上；
    // 这种情况回 502 会被客户端当临时故障重试，不会触发压缩。
    const recordFailure = (o) => {
      if (internal) return;
      try {
        usageStore.record({
          at: nowMs(), route: routeName, requestedModel: requested, provider: null, model: null,
          account: null, stream: !!payload.stream, ok: false, ...o,
          elapsedMs: nowMs() - requestStartedAt,
        });
      } catch {}
    };
    if (plan.attempts.length === 0 && plan.hardSkipped.some((s) => s.reason === 'context_limited')) {
      const msg = `prompt is too long: estimate ${estimate} tokens exceeds upstream context limit`;
      logError(`[pool] toollong ${routeName} ${msg}`);
      recordFailure({ status: 400, outcome: 'too_long', errorKind: 'context_limited', error: msg });
      res.removeListener('close', onResClose);
      return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: msg } });
    }

    const out = await dispatchMessages({
      cfg, routeName, plan, payload, req, res, clientAbort, fx,
      timeouts: timeoutsOf(cfg), sticky, ck, estimate, internal, seedTried,
      maxAccountSwitches: Number.isFinite(Number(cfg?.maxAccountSwitches)) ? Number(cfg.maxAccountSwitches) : 8,
      outputFormat,
    });
    res.removeListener('close', onResClose);
    // 换号统计（方向 D）：switches = 本次尝试的条目数，rescued = 换过号才成功
    try { if (out.switches > 0) runtimeStats.switches += out.switches - 1; if (out.rescued) runtimeStats.rescued += 1; } catch {}
    if (out.responded) return;
    if (clientAbort.signal.aborted) { // 客户端已走，无需回包
      recordFailure({ status: 499, outcome: 'client_closed', errorKind: 'client_closed', error: 'client closed' });
      return;
    }

    // 整条链都因上下文超长失败：回 400 让客户端压缩；消息必须以 "prompt is too long" 开头
    if (out.tooLongDetail != null) {
      const msg = `prompt is too long: ${String(out.tooLongDetail).slice(0, 200)}`;
      recordFailure({ status: 400, outcome: 'too_long', errorKind: 'context_limited', error: msg });
      return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: msg } });
    }

    const line = `[pool] 502 ${routeName}: ${out.logLine.join(' | ') || '(all skipped)'} ${out.tried.join(' | ')}`;
    logError(line);
    recordFailure({ status: 502, outcome: 'failed', errorKind: 'all_unavailable', error: (out.tried.join(' | ') || '(all skipped)').slice(0, 300) });
    json(res, 502, {
      type: 'error',
      error: { type: 'upstream_error', message: `所有上游都不可用: ${out.tried.join(' | ')}` },
      tried: out.tried,
    });
  }

  /**
   * 捕获式响应对象：给 dispatchMessages 当 res 用，把写出的 body 收集到 buf 里（不发给客户端）。
   * 用于 panel 成员并行调用：成员的真实回复要拿回来做融合。
   */
  function makeCaptureRes() {
    const cap = { status: 0, headers: {}, chunks: [], ended: false, destroyed: false, writableEnded: false, _resolved: null };
    const done = new Promise((resolve) => { cap._resolved = resolve; });
    cap.writeHead = (status, headers) => { cap.status = status; cap.headers = headers || {}; return cap; };
    cap.write = (chunk) => { try { cap.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); } catch {} return true; };
    cap.end = (chunk) => { if (chunk) cap.write(chunk); if (!cap.ended) { cap.ended = true; cap.writableEnded = true; try { cap._resolved(); } catch {} } return cap; };
    cap.on = () => cap; cap.once = () => cap; cap.removeListener = () => cap; cap.emit = () => false;
    cap.getHeader = () => null; cap.setHeader = () => {}; cap.setNoDelay = () => {};
    cap.socket = { setNoDelay: () => {} };
    cap.text = () => Buffer.concat(cap.chunks).toString('utf8');
    cap.json = () => { try { return JSON.parse(cap.text()); } catch { return null; } };
    cap.done = done;
    return cap;
  }

  /** 跑一个成员请求（model=member），捕获它的 Anthropic Message 文本。失败返回 { error }。 */
  async function runMemberCapture(req, cfg, payload, member, { fx, internal, panelDepth = 0 }) {
    // 用成员名替换 model，走同一条 runMessagesCore（outputFormat=anthropic，非流式由调用方保证）
    const memberPayload = { ...payload, model: member, stream: false };
    const cap = makeCaptureRes();
    try {
      await runMessagesCore(req, cap, cfg, memberPayload, { fx, internal, outputFormat: 'anthropic', panelDepth: (panelDepth || 0) + 1 });
    } catch (e) {
      return { member, error: String(e?.message || e) };
    }
    if (cap.status !== 200) {
      let err = '';
      try { const j = cap.json(); err = j?.error?.message || j?.error || ''; } catch {}
      return { member, error: err || `HTTP ${cap.status}` };
    }
    const msg = cap.json();
    const text = extractTextFromAnthropicMessage(msg);
    return { member, text, model: msg?.model || member, usage: msg?.usage || null };
  }

  /**
   * Panel：把同一个请求并行发给各成员，收集回答；有 merge 模型时再让汇总模型融合成最终结论。
   * 客户端收到一个 Anthropic Message（非流式），内容包含各成员回答 + 融合结论。
   */
  async function runPanel(req, res, cfg, payload, { fx, internal, outputFormat, panelName, panelDepth = 0 }) {
    const name = String(panelName || '');
    const members = panelMembers(cfg, name);
    if (members.length === 0) {
      return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `panel ${name} 没有成员` } });
    }
    // 各成员并行跑（用捕获式 res，不直接写客户端）
    const results = await Promise.all(members.map((m) => runMemberCapture(req, cfg, payload, m, { fx, internal, panelDepth })));
    const answers = results.filter((r) => !r.error).map((r) => ({ member: r.member, text: r.text || '' }));
    const failed = results.filter((r) => r.error).map((r) => ({ member: r.member, error: r.error }));
    if (answers.length === 0) {
      return json(res, 502, { type: 'error', error: { type: 'upstream_error', message: `panel ${name} 所有成员都失败: ${failed.map((f) => f.member + ':' + f.error).join(' | ')}` } });
    }
    const question = (() => {
      try { return payload.messages?.filter((m) => m.role === 'user').map((m) => typeof m.content === 'string' ? m.content : (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'text').map((b) => b.text).join('') : '')).join('\n').slice(0, 4000); } catch { return ''; }
    })();
    // Review 阶段（可选，panel 配置 review === true 才启用）：把匿名化后的各答案并行发给每个成员互评
    let reviews = [];
    if (panelReviewEnabled(cfg, name)) {
      const reviewPrompt = buildReviewPrompt(question, anonymizeAnswers(answers));
      const reviewPayload = { model: '', max_tokens: payload.max_tokens || 2048, stream: false, messages: [{ role: 'user', content: reviewPrompt }] };
      const reviewMembers = answers.map((a) => a.member);
      const rr = await Promise.all(reviewMembers.map((m) => runMemberCapture(req, cfg, reviewPayload, m, { fx, internal, panelDepth })));
      reviews = rr.filter((r) => !r.error).map((r) => ({ member: r.member, text: r.text || '' }));
    }
    // 可选融合：把各成员回答（+ 互评）喂给 merge 模型
    const mergeModel = panelMergeModel(cfg, name);
    let merged = '';
    if (mergeModel) {
      const mergePayload = { model: mergeModel, max_tokens: payload.max_tokens || 2048, stream: false, messages: [{ role: 'user', content: buildMergePrompt(question, answers, reviews) }] };
      const mr = await runMemberCapture(req, cfg, mergePayload, mergeModel, { fx, internal, panelDepth });
      if (!mr.error) merged = mr.text || '';
    }
    const text = formatPanelAnswer(answers, { merged, reviews });
    const msg = {
      id: 'msg_panel_' + crypto.randomBytes(8).toString('hex'),
      type: 'message', role: 'assistant', model: name,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    if (outputFormat === 'openai') {
      // 转成 OpenAI chat.completion 响应
      const oai = {
        id: 'chatcmpl-' + crypto.randomBytes(8).toString('hex'),
        object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: name,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      };
      return json(res, 200, oai);
    }
    return json(res, 200, msg);
  }

  /** /v1/chat/completions：OpenAI Chat 协议入站 → 转 Anthropic → 走同一套路由/故障转移 → 输出转回 OpenAI 格式 */
  async function handleOpenAIChat(req, res, cfg) {
    const fx = isInternalRequest(req) ? noopEffects : realEffects;
    const internal = fx === noopEffects;
    if (!authorized(cfg, req)) {
      return json(res, 401, { error: { message: 'invalid pool api key', type: 'authentication_error' } });
    }
    let raw;
    try { raw = await readBody(req); }
    catch (e) { return json(res, 400, { error: { message: 'invalid body: ' + e.message, type: 'invalid_request_error' } }); }
    let oai;
    try { oai = JSON.parse(raw.toString('utf8')); }
    catch { return json(res, 400, { error: { message: 'invalid json body', type: 'invalid_request_error' } }); }
    if (!oai || typeof oai !== 'object' || !Array.isArray(oai.messages) || oai.messages.length === 0) {
      return json(res, 400, { error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' } });
    }
    // OpenAI 请求 → Anthropic 请求（保留 model 原样，让 resolveModelRoute 用同一套别名/模型组解析）
    const payload = openAIToAnthropicRequest(oai, oai.model || '');
    return runMessagesCore(req, res, cfg, payload, { fx, internal, outputFormat: 'openai' });
  }

  async function handleModels(req, res, cfg) {
    if (!authorized(cfg, req)) return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid pool api key' } });
    let data = listModelEntries(cfg);
    // ?capability=vision / ?capability=tools：按能力过滤（能力元数据来自 route/modelGroup/provider 的 capabilities）
    // ?strength=code / ?maxPrice=0.01：按擅长领域 / 价格上限过滤（与 capability 为 AND 叠加）
    try {
      const sp = new URL(req.url, 'http://localhost').searchParams;
      const q = sp.get('capability');
      if (q) data = filterEntriesByCapability(data, q);
      const s = sp.get('strength');
      if (s) data = filterEntriesByStrength(data, s);
      const mp = sp.get('maxPrice');
      if (mp !== null && mp !== '') data = filterEntriesByMaxPrice(data, mp);
    } catch {}
    json(res, 200, { object: 'list', data, has_more: false, first_id: data[0]?.id || null, last_id: data.at(-1)?.id || null });
  }

  async function handleAdminStatus(req, res, cfg) {
    json(res, 200, { listen: cfg.listen, defaultRoute: cfg.defaultRoute, routes: describeRoutes(cfg) });
  }

  async function handleAdminMetrics(req, res) {
    json(res, 200, {
      at: new Date().toISOString(),
      providers: health.snapshot(),
      contextLimits: contextLimits.snapshot(),
      stickiness: { size: stickiness.size },
      accounts: accountPool.snapshot(),
      // 方向 D：换号次数 / 换号救回次数
      switches: runtimeStats.switches,
      rescued: runtimeStats.rescued,
    });
  }

  /** 统一改模型：见 pool.mjs 底部用法 */
  async function handleAdminModel(req, res, cfg) {
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { error: 'invalid json' }); }
    const action = actionFromLegacyBody(body);
    if (!action) return json(res, 400, { error: '用法: {provider,model} 或 {provider,apiKey} 或 {route,chain}' });
    try {
      // 与自修的「配置类动作」共用同一套原语与校验（lib/config-actions.mjs）
      const { draft, updated } = applyConfigAction(store.load(), action, { allowApiKey: true });
      store.save(draft);
      return json(res, 200, { ok: true, updated });
    } catch (e) {
      if (e instanceof ConfigActionError) return json(res, e.status, { error: e.message });
      return json(res, 400, { error: String(e?.message || e) });
    }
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

  /** /admin/usage：用量聚合（?days=7，0=全部；可选 since/until/sinceDay） */
  function handleAdminUsage(req, res) {
    const sp = new URL(req.url, 'http://localhost').searchParams;
    const opts = {};
    if (sp.has('days')) opts.days = sp.get('days');
    if (sp.has('since')) opts.since = sp.get('since');
    if (sp.has('until')) opts.until = sp.get('until');
    const summary = usageStore.summary(opts);
    let estimates = [];
    try {
      estimates = creditBalances.summary(rangeMsFromSummaryRange(summary.range));
    } catch {}
    return json(res, 200, applyCreditEstimates(summary, estimates));
  }

  /** /admin/usage/recent：最近请求明细（?days=&ok=&provider=&model=&route=&account=&q=&limit=&offset=） */
  function handleAdminUsageRecent(req, res) {
    const sp = new URL(req.url, 'http://localhost').searchParams;
    const opts = {};
    for (const k of ['days', 'since', 'until', 'ok', 'provider', 'model', 'route', 'account', 'outcome', 'q', 'limit', 'offset']) {
      if (sp.has(k)) opts[k] = sp.get(k);
    }
    return json(res, 200, usageStore.recent(opts));
  }

  /** 手动查询单个（或全部）豆包账号槽积分与账号信息（绕过 ui-data 缓存） */
  async function handleAdminDoubaoBalance(req, res, cfg) {
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, error: 'invalid json' }); }
    const pv = cfg.providers?.doubao || {};
    const base = String(pv.baseUrl || 'http://127.0.0.1:8791').replace(/\/+$/, '');
    const slotParam = body && body.slot !== undefined && body.slot !== null && body.slot !== '' ? Number(body.slot) : null;
    if (slotParam !== null && (!Number.isInteger(slotParam) || slotParam < 1)) {
      return json(res, 400, { ok: false, error: 'invalid slot' });
    }
    const qs = new URLSearchParams({ refresh: '1' });
    if (slotParam !== null) qs.set('slot', String(slotParam));
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, 15000);
    try {
      const r = await fetch(`${base}/admin/balances?${qs.toString()}`, {
        headers: { 'x-api-key': pv.apiKey || '' },
        signal: ctl.signal,
      });
      const j = await r.json().catch(() => null);
      ui.clearCache();
      if (!r.ok || !j) return json(res, 502, { ok: false, error: (j && j.error) || `HTTP ${r.status}` });
      const slots = Array.isArray(j.slots) ? j.slots : [];
      return json(res, 200, { ok: true, slots, slot: slotParam !== null ? (slots[0] || null) : null });
    } catch (e) {
      return json(res, 502, { ok: false, error: String(e?.message || e) });
    } finally { clearTimeout(timer); }
  }

  /** 手动触发签到：跑 checkin.py（Windows 下用 python） */
  async function handleAdminCheckin(req, res) {
    try {
      const { execFile } = await import('node:child_process');
      const script = path.join(ROOT, 'checkin.py');
      execFile('python', [script], { cwd: ROOT, timeout: 120000 }, (err, stdout, stderr) => {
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
      store.update((draft) => {
        draft.providers[provider].baseUrl = candidate.baseUrl;
        draft.providers[provider].apiKey = candidate.apiKey;
        draft.providers[provider].model = candidate.model;
      });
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
    let n;
    try {
      // 与路由预判用同一套估算（system / tool_use / tool_result / tools 都计入），不再按原始 JSON 字数另算一套
      n = estimateRequestTokens(JSON.parse(text));
    } catch {
      n = Math.max(1, estimateTokens(text));
    }
    json(res, 200, { input_tokens: n });
  }

  function handleAdminResetCooldown(req, res) {
    health.reset(); contextLimits.reset(); stickiness.clear(); accountPool.reset();
    return json(res, 200, { ok: true, cleared: true });
  }

  function handleSelfcheckGet(req, res) {
    return json(res, 200, { latest: selfcheck.latest(), due: selfcheck.due('08:30'), repair: repairWorker.status() });
  }

  async function handleSelfcheckPost(req, res) {
    let body = {};
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch {}
    const report = await selfcheck.run({ reason: 'manual', probe: body.probe !== false, repair: body.repair !== false });
    // LLM 自修：默认跟随 repair（body.diagnose 可显式关掉）
    if (body.diagnose !== false && body.repair !== false) {
      try {
        const r = await repairWorker.runAfterSelfcheck(report, { scheduled: false, dataDir: DATA_DIR, downstreamOrigins: Object.keys(DOWNSTREAM_RESTART) });
        report.repair = { status: r.status, reason: r.reason || '', needsHuman: !!r.needsHuman, autoActions: r.autoActions || [], proposals: (r.proposals || []).map((p) => ({ id: p.id, kind: p.kind || 'config', action: p.action, rationale: p.rationale, confidence: p.confidence })), rejected: r.rejected || [], fingerprint: r.fingerprint || '' };
      } catch (e) {
        report.repair = { status: 'error', reason: String(e?.message || e).slice(0, 200) };
      }
      try { fs.writeFileSync(path.join(DATA_DIR, 'state', `selfcheck-${report.day}.json`), JSON.stringify(report, null, 2) + '\n', 'utf8'); } catch {}
    }
    ui.clearCache();
    return json(res, 200, report);
  }

  async function handleRepairDecide(req, res) {
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, error: 'invalid json' }); }
    const id = String(body.id || '');
    const decision = String(body.decision || '');
    if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
    const r = await repairWorker.decide({ id, decision });
    ui.clearCache();
    if (!r.ok) return json(res, r.status || 400, { ok: false, error: r.error });
    return json(res, 200, { ok: true, id: r.id, status: r.status, detail: r.detail || '', recheck: r.recheck || null });
  }

  async function handleRepairRollback(req, res) {
    let body;
    try { body = JSON.parse((await readBody(req)).toString('utf8') || '{}'); } catch { return json(res, 400, { ok: false, error: 'invalid json' }); }
    const id = String(body.id || '');
    if (!id) return json(res, 400, { ok: false, error: '缺少 id' });
    const r = await repairWorker.rollback({ id });
    ui.clearCache();
    if (!r.ok) return json(res, r.status || 400, { ok: false, error: r.error });
    return json(res, 200, { ok: true, id: r.id, status: r.status });
  }

  async function handleAccountList(req, res) {
    return json(res, 200, await accountAdd.list());
  }

  /** 管理页静态资源三件套（web/index.html + styles.css + app.js） */
  const WEB_DIR = path.join(ROOT, 'web');
  function serveWebFile(res, name) {
    const file = path.join(WEB_DIR, name);
    let buf;
    try { buf = fs.readFileSync(file); } catch { return json(res, 404, { error: 'not found' }); }
    res.writeHead(200, { 'content-type': WEB_TYPES[path.extname(name)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(buf);
  }

  // 路由名（dispatch.mjs）→ 处理函数
  const ROUTE_HANDLERS = {
    messages: (req, res, cfg) => handleMessages(req, res, cfg),
    openaiChat: (req, res, cfg) => handleOpenAIChat(req, res, cfg),
    countTokens: (req, res) => handleCountTokens(req, res),
    models: (req, res, cfg) => handleModels(req, res, cfg),
    adminStatus: (req, res, cfg) => handleAdminStatus(req, res, cfg),
    adminMetrics: (req, res) => handleAdminMetrics(req, res),
    adminModel: (req, res, cfg) => handleAdminModel(req, res, cfg),
    adminConfig: (req, res, cfg) => handleAdminConfig(req, res, cfg),
    adminApikey: (req, res, cfg) => handleAdminApikey(req, res, cfg),
    adminGinkaMark: (req, res) => handleAdminGinkaMark(req, res),
    adminResetCooldown: (req, res) => handleAdminResetCooldown(req, res),
    uiData: (req, res) => handleUiData(req, res),
    adminUsage: (req, res) => handleAdminUsage(req, res),
    adminUsageRecent: (req, res) => handleAdminUsageRecent(req, res),
    adminCheckin: (req, res) => handleAdminCheckin(req, res),
    adminDoubaoBalance: (req, res, cfg) => handleAdminDoubaoBalance(req, res, cfg),
    selfcheckGet: (req, res) => handleSelfcheckGet(req, res),
    selfcheckPost: (req, res) => handleSelfcheckPost(req, res),
    repairDecide: (req, res) => handleRepairDecide(req, res),
    repairRollback: (req, res) => handleRepairRollback(req, res),
    accountList: (req, res) => handleAccountList(req, res),
    accountAction: (req, res, cfg, params) => handleAdminAccountPost(req, res, params.action),
    webIndex: (req, res) => serveWebFile(res, 'index.html'),
    webStyles: (req, res) => serveWebFile(res, 'styles.css'),
    webApp: (req, res) => serveWebFile(res, 'app.js'),
    health: (req, res) => json(res, 200, { ok: true, ts: nowMs() }),
  };

  const server = http.createServer(async (req, res) => {
    let cfg;
    try { cfg = store.load(); } catch (e) { return json(res, 500, { error: 'config load failed: ' + e.message }); }
    const url = new URL(req.url, 'http://localhost');
    try {
      // 管理面鉴权：/admin/* 与 /ui-data 只认配置里的 poolApiKey（/v1/* 各自内部再鉴权）
      if (isAdminPath(url.pathname) && !authorized(cfg, req)) {
        return json(res, 401, { error: 'invalid pool api key' });
      }
      const route = resolveRoute(req.method, url.pathname);
      const handler = route && ROUTE_HANDLERS[route.name];
      if (!handler) return json(res, 404, { error: 'not found' });
      return await handler(req, res, cfg, route.params || {});
    } catch (e) {
      try { if (!res.headersSent) json(res, 500, { type: 'error', error: { type: 'api_error', message: String(e?.message || e) } }); else res.end(); } catch {}
    }
  });

  function listen(cfg, onListen) {
    const [host, portStr] = String(cfg.listen || '127.0.0.1:8799').split(':');
    server.listen(Number(portStr), host, () => {
      console.log(`[credit-hub] 额度池已启动 http://${host}:${portStr}`);
      console.log(`[credit-hub] Claude Code 接入: ANTHROPIC_BASE_URL=http://${host}:${portStr}  ANTHROPIC_API_KEY=***（见 config.json poolApiKey）`);
      console.log(`[credit-hub] 管理页面: http://${host}:${portStr}/ui`);
      console.log(`[credit-hub] 当前链路: ${(cfg.routes?.[cfg.defaultRoute]?.chain || []).map(e => e.provider + '(' + (e.model || '') + ')').join(' → ')}`);
      try { onListen?.(); } catch {}
    });
  }

  // 每天 08:30（北京时间）切 GINKA 窗口后：先跑签到（checkin.py，按额度升序签到并写 checkin-YYYY-MM-DD.json），
  // 再做一次全量自检（lib/selfcheck.mjs：配置 / 路由 / 下游 / 账号 / 上游探活），结果落盘 state/selfcheck-YYYY-MM-DD.json。
  // 「该不该跑」以 state 下当天有没有结果文件判定，所以进程 08:30 没开机、当天晚些才起来也会自动补跑一次。
  let scheduledRunning = false;
  function runPy(script) {
    return new Promise((resolve) => {
      import('node:child_process').then(({ execFile }) => {
        execFile('python', [path.join(ROOT, script)], { cwd: ROOT, timeout: 180000 }, (err, stdout) => {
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
      // 定时自检后再跑一次 LLM 自修（每日定时最多 1 次；残留问题由它诊断）
      try {
        const rr = await repairWorker.runAfterSelfcheck(report, { scheduled: true, dataDir: DATA_DIR, downstreamOrigins: Object.keys(DOWNSTREAM_RESTART) });
        report.repair = { status: rr.status, reason: rr.reason || '', needsHuman: !!rr.needsHuman, autoActions: rr.autoActions || [], proposals: (rr.proposals || []).map((p) => ({ id: p.id, kind: p.kind || 'config', action: p.action, rationale: p.rationale, confidence: p.confidence })), rejected: rr.rejected || [], fingerprint: rr.fingerprint || '' };
        if (rr.status === 'diagnosed') logError(`[repair] 诊断完成：状态动作 ${(rr.autoActions || []).filter((a) => a.ok).length}/${(rr.autoActions || []).length} 成功，配置提议 ${(rr.proposals || []).length} 条`);
        else if (rr.status !== 'not_needed') logError(`[repair] ${rr.status}: ${rr.reason || ''}`);
        try { fs.writeFileSync(path.join(DATA_DIR, 'state', `selfcheck-${report.day}.json`), JSON.stringify(report, null, 2) + '\n', 'utf8'); } catch {}
      } catch (e) { logError('[repair] error ' + (e?.message || e)); }
      return report;
    } catch (e) {
      logError('[selfcheck] error ' + (e?.message || e));
      return null;
    } finally { scheduledRunning = false; }
  }
  // 半分钟粒度轮询：当天还没自检过且已过 08:30 就触发（补跑最多延迟 30 秒）
  // CREDIT_HUB_SELFCHECK_SCHEDULE=off：测试/临时隔离时关掉定时自检（手动 POST /admin/selfcheck 仍可用）
  const selfcheckScheduleOff = () => String(process.env.CREDIT_HUB_SELFCHECK_SCHEDULE || '').toLowerCase() === 'off';
  function maybeSelfcheck() {
    if (selfcheckScheduleOff()) return;
    try {
      if (selfcheck.due('08:30')) void runScheduledSelfcheck('schedule');
    } catch {}
  }

  // ---------------------------------------------------------------------------
  // 自检自修（repairers）：只做有明确修复手段的事；修不了的（缺凭据 / 上游持续报错等）留给报告
  // ---------------------------------------------------------------------------
  // 可自动重新拉起的本机下游代理（与开机自启 watchdog 的映射一致）
  const DOWNSTREAM_RESTART = {
    'http://127.0.0.1:3088': { cwd: path.join(ROOT, 'workbuddy-api-proxy'), script: 'src/index.js' },
    'http://127.0.0.1:8791': { cwd: path.join(ROOT, 'doubao-proxy'), script: 'server.mjs' },
  };

  async function repairResetCooldown(provider) {
    const cleared = health.clearCooldown(provider);
    if (cleared) logError('[selfcheck-repair] 清除 provider 级冷却: ' + provider);
    return { ok: cleared, detail: cleared ? '探活已通过，清除冷却与连续失败计数' : '不在冷却中' };
  }

  async function repairClearAccountCooldowns(provider) {
    const n = health.clearAccountCooldowns(provider);
    if (n > 0) logError('[selfcheck-repair] 清除账号级冷却: ' + provider + '（' + n + ' 个号）');
    return { ok: n > 0, detail: n > 0 ? `已清除 ${n} 个账号的冷却` : '没有处于冷却中的账号' };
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
      if (!pv || (pv.accountsKind || 'minimax') !== 'minimax') return [];
      accountPool.register('minimax', { accountsKind: pv.accountsKind || 'minimax', accountsFile: pv.accountsFile });
      const refreshed = await accountPool.refreshExpiring('minimax');
      for (const k of refreshed) logError('[minimax-refresh] ' + k + ' refreshed');
      return refreshed;
    } catch (e) { try { logError('[minimax-refresh] error ' + (e?.message || e)); } catch {} return []; }
  }

  const timers = [];

  /** 启动：定时任务（token 刷新 / 每日自检）+ 监听端口。
   *  自检必须在监听成功之后才跑：端到端探测要 loopback 打自己，先跑必误报。 */
  function start(cfg = store.load()) {
    void refreshMinimaxTokens();
    timers.push(setInterval(() => { void refreshMinimaxTokens(); }, 30 * 60 * 1000));
    timers.push(setInterval(maybeSelfcheck, 30000));
    // 余额快照采集：启动后很快跑一次，之后按 usage.balancePollMs 定时（默认 3 分钟，0 关闭）
    const rawPoll = (() => { try { return cfg?.usage?.balancePollMs; } catch { return undefined; } })();
    const pollMs = rawPoll === undefined || rawPoll === null || rawPoll === '' ? 180000 : Number(rawPoll);
    if (Number.isFinite(pollMs) && pollMs > 0) {
      const every = Math.max(60000, pollMs);
      const t0 = setTimeout(() => { void creditBalances.refresh(); }, Math.min(3000, every));
      t0.unref?.();
      const t1 = setInterval(() => { void creditBalances.refresh(); }, every);
      t1.unref?.();
      timers.push(t0, t1);
    }
    listen(cfg, () => { maybeSelfcheck(); });
  }

  // 优雅退出：退出前把队列里的日志刷盘，避免最后几行访问日志丢掉
  function shutdown() {
    for (const t of timers) clearInterval(t);
    timers.length = 0;
    try {
      server.close(() => {
        Promise.allSettled([accessLog.flush(), errorLog.flush()]).finally(() => process.exit(0));
      });
    } catch { process.exit(0); }
    setTimeout(() => process.exit(0), 2000).unref();
  }

  return { server, store, health, ginkaMark, contextLimits, stickiness, accountPool, usageStore, creditBalances, ui, accountAdd, selfcheck, repairWorker, repairStore, start, shutdown, listen };
}
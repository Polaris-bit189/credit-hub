/**
 * 每日自检（daily self-check）
 *
 * 目的：每天在固定时刻（如北京时间 08:30）跑一次「网关整体是否正常」的全量体检，
 * 结果落盘（state/selfcheck-YYYY-MM-DD.json）并可在管理页查看；错过时刻也能补跑。
 *
 * 设计要点：
 *  - 自检本身不依赖外部脚本：原来由 pool.mjs 调 Python 的 selfcheck.py，
 *    现在改成 lib 里的纯 JS 模块，能单测、也能被 pool 直接调用。
 *  - 「是否该跑」用「当天是否已有结果文件」判定（不是内存里的 day 标记），
 *    这样 08:30 时进程没开机、当天稍晚才起来也能补跑（catch-up）。
 *  - 检查项分六类：
 *      config     —— 配置结构自洽（链上的 provider 都存在、都有凭据、defaultRoute 有效）
 *      downstream —— 本机下游代理（workbuddy / doubao 等）是否活着（先 TCP 再 HTTP，404 不算挂）
 *      host       —— 主机侧（磁盘/可写/日志/state 体积/监听地址/watchdog 心跳）
 *      accounts   —— 账号/余额/签到状态（多号是否存在、token 是否临期、今天签了没）
 *      probe      —— 真实发一次极小请求（max_tokens=1）验证上游真的能用（并发；可关）
 *      e2e        —— loopback 请求自己的 /v1/messages（内部豁免，不污染运行时状态）
 *  - 检查之后是**自修阶段**（repairers 钩子，均可省）：清掉「探活已通过却还在冷却」的 provider 冷却、
 *    验证并清除误标的当日耗尽标记、重跑失败的今日签到、刷新临期 token、拉起挂掉的本机下游；
 *    修复成功后会复检受影响的项目，动作与结果记入报告的 repairs 数组（run({repair:false}) 可只检不修）。
 *  - 探活本身不污染网关健康状态（不写 cooldown / 计数），只报告事实。
 *  - 每条检查都有 severity / transient / code（见 lib/selfcheck-report.mjs）；报告带 verdict 结论。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { decorateCheck, buildSummary, buildVerdict } from './selfcheck-report.mjs';

/** 北京时间偏移（毫秒） */
export const BEIJING_OFFSET_MS = 8 * 3600 * 1000;

/** 自检结果默认保留天数 */
export const DEFAULT_KEEP_DAYS = 14;

/** "HH:MM" → { hour, minute }；非法输入回落到 08:30 */
export function parseAt(at) {
  const fallback = { hour: 8, minute: 30 };
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(String(at || '').trim());
  if (!m) return fallback;
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (!(hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59)) return fallback;
  return { hour, minute };
}

/** 取北京时间的 { day, hhmm, minutes } */
export function beijingNow(ts = Date.now()) {
  const d = new Date(ts + BEIJING_OFFSET_MS);
  const day = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
  const hour = d.getUTCHours();
  const minute = d.getUTCMinutes();
  return { day, hhmm: String(hour).padStart(2, '0') + ':' + String(minute).padStart(2, '0'), minutes: hour * 60 + minute };
}

/**
 * 今天是否该跑自检：当天没有结果文件，且当前时间已过设定的时刻。
 * @param {string} lastDay 已有结果文件的日期（YYYY-MM-DD），空表示还没跑过
 */
export function isDue({ lastDay = '', ts = Date.now(), at = '08:30' } = {}) {
  const now = beijingNow(ts);
  const { hour, minute } = parseAt(at);
  if (lastDay && lastDay === now.day) return false;
  return now.minutes >= hour * 60 + minute;
}

/** 列出 state 目录里已有的自检结果文件（按日期升序） */
export function listSelfcheckFiles(stateDir) {
  try {
    return fs.readdirSync(stateDir)
      .filter((f) => /^selfcheck-\d{4}-\d{2}-\d{2}\.json$/.test(f))
      .sort();
  } catch { return []; }
}

/** 读取最近一次自检结果；没有则返回 null */
export function readLatestSelfcheck(stateDir) {
  const files = listSelfcheckFiles(stateDir);
  if (!files.length) return null;
  try { return JSON.parse(fs.readFileSync(path.join(stateDir, files.at(-1)), 'utf8')); }
  catch { return null; }
}

/** 只保留最近 keepDays 天的自检结果文件，返回被删掉的文件名 */
export function pruneSelfcheckFiles(stateDir, keepDays = DEFAULT_KEEP_DAYS) {
  const files = listSelfcheckFiles(stateDir);
  const keep = Math.max(1, keepDays);
  const removed = [];
  for (const f of files.slice(0, Math.max(0, files.length - keep))) {
    try { fs.rmSync(path.join(stateDir, f), { force: true }); removed.push(f); } catch {}
  }
  return removed;
}

/** 统一的检查项结构 */
function check(id, label, status, detail = '', extra = {}) {
  return { id, label, status, detail: String(detail || '').slice(0, 400), ...extra };
}

const OK = 'ok', WARN = 'warn', FAIL = 'fail', SKIP = 'skip';

/** 带并发上限的 map（保持结果顺序） */
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const n = Math.max(1, Math.min(items.length || 1, limit || 1));
  const workers = new Array(n).fill(0).map(async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/** 默认 TCP 连通性探针（只建立连接就关，不发数据） */
function defaultTcpProbe(host, port, timeoutMs = 3000) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch {}
      resolve(v);
    };
    sock.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout' }));
    sock.on('connect', () => finish({ ok: true }));
    sock.on('error', (e) => finish({ ok: false, error: String(e?.code || e?.message || e) }));
  });
}

/** 校验 healthPath：必须以 / 开头、<=100 字符、无控制字符；非法返回 '' */
export function normalizeHealthPath(p) {
  const s = String(p || '').trim();
  if (!s || s.length > 100 || !s.startsWith('/')) return '';
  if (/[\x00-\x1f\x7f]/.test(s)) return '';
  return s;
}

/**
 * @param {object} opts
 * @param {() => object} opts.getCfg          取当前配置
 * @param {(cfg: object) => object} opts.describeRoutes  取路由状态
 * @param {string} opts.stateDir              自检结果目录
 * @param {() => Promise<object>} [opts.collectUiData]  取账号/余额聚合（可省）
 * @param {(provider: string, o?: object) => Promise<object>} [opts.probeProvider] 真实探活（可省）
 * @param {(o: object) => Promise<object>} [opts.e2eProbe] 端到端探测（可省；跳过返回 {skip:true}）
 * @param {(cfg: object) => Promise<object[]>} [opts.hostChecks] 主机侧检查（可省）
 * @param {(cfg: object) => object} [opts.getRouteUsability] 路线可用性（可省）
 * @param {(host: string, port: number, timeoutMs?: number) => Promise<{ok:boolean,error?:string}>} [opts.tcpProbe]
 * @param {string[]} [opts.selfOrigins] 额度池自身监听 origin（不纳入下游检查）
 * @param {object} [opts.repairers] 自修钩子（均可省）
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.now]
 */
export function createSelfcheck({
  getCfg,
  describeRoutes,
  stateDir,
  collectUiData = null,
  probeProvider = null,
  e2eProbe = null,
  hostChecks = null,
  getRouteUsability = null,
  tcpProbe = defaultTcpProbe,
  selfOrigins = [],
  repairers = null,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
} = {}) {
  /** 自身监听 origin 集合（延迟取值：server.address() 要等 listen 之后才有） */
  function isSelfOrigin(origin) {
    let list = [];
    try { list = typeof selfOrigins === 'function' ? selfOrigins() : selfOrigins; } catch {}
    return (list || []).some((s) => String(s || '').replace(/\/+$/, '') === origin);
  }

  function fileFor(day) { return path.join(stateDir, `selfcheck-${day}.json`); }

  /** 最近一次结果（读盘） */
  function latest() { return readLatestSelfcheck(stateDir); }

  /** 今天是否该跑（按结果文件判定） */
  function due(at = '08:30') {
    const files = listSelfcheckFiles(stateDir);
    const lastDay = files.length ? files.at(-1).slice('selfcheck-'.length, -'.json'.length) : '';
    return isDue({ lastDay, ts: now(), at });
  }

  async function httpOk(url, timeoutMs = 8000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => { try { ctl.abort(); } catch {} }, timeoutMs);
    try {
      const r = await fetchImpl(url, { signal: ctl.signal });
      return { status: r.status, ok: r.ok };
    } catch (e) {
      return { status: 0, ok: false, error: String(e?.message || e) };
    } finally { clearTimeout(timer); }
  }

  /** 配置自洽性检查（纯函数，可单测） */
  function checkConfig(cfg) {
    const checks = [];
    const providers = cfg?.providers || {};
    const routes = cfg?.routes || {};
    if (!cfg || typeof cfg !== 'object') return [check('config', '配置', FAIL, 'config 不是对象')];
    if (!routes || typeof routes !== 'object' || !Object.keys(routes).length) {
      checks.push(check('config.routes', '路由定义', FAIL, 'config.routes 为空'));
    }
    if (cfg.defaultRoute && !routes[cfg.defaultRoute]) {
      checks.push(check('config.defaultRoute', '默认路由', FAIL, `defaultRoute=${cfg.defaultRoute} 不在 routes 里`));
    }
    const missing = [];
    const noCred = [];
    for (const [name, route] of Object.entries(routes)) {
      for (const e of route?.chain || []) {
        const pv = providers[e.provider];
        if (!pv) { missing.push(`${name}→${e.provider}`); continue; }
        const hasKey = !!pv.apiKey;
        const hasAccounts = !!pv.accountsKind;
        // 占位兑底槽（placeholder）等用户自己填 key：没填不算失败，运行时也会被 no_apiKey 跳过
        if (!hasKey && !hasAccounts && !pv.placeholder) noCred.push(`${name}→${e.provider}`);
      }
    }
    if (missing.length) checks.push(check('config.providers', '链路 provider 存在', FAIL, `缺失: ${missing.join(', ')}`));
    else checks.push(check('config.providers', '链路 provider 存在', OK, '全部存在'));
    if (noCred.length) checks.push(check('config.credentials', 'provider 凭据', FAIL, `无 apiKey 且无账号文件: ${noCred.join(', ')}`));
    else checks.push(check('config.credentials', 'provider 凭据', OK, '全部有凭据'));
    return checks;
  }

  /** 本机下游代理探活：先 TCP 看端口是否真的开了，再 HTTP GET 看进程是否在服务（404 不算挂） */
  async function checkDownstream(cfg) {
    const checks = [];
    const seen = new Map(); // origin -> { provider, healthPath }
    for (const [name, pv] of Object.entries(cfg?.providers || {})) {
      const base = String(pv?.baseUrl || '');
      const m = /^http:\/\/127\.0\.0\.1:(\d+)/.exec(base);
      if (!m) continue;
      const origin = m[0];
      if (isSelfOrigin(origin)) continue; // 额度池自身监听地址不纳入下游检查
      if (!seen.has(origin)) seen.set(origin, { provider: name, healthPath: normalizeHealthPath(pv.healthPath) });
    }
    for (const [origin, info] of seen) {
      const id = `downstream${origin}`;
      const label = `下游 ${origin}`;
      const port = Number(origin.match(/:(\d+)$/)[1]);
      const tcp = await tcpProbe('127.0.0.1', port, 3000);
      if (!tcp || !tcp.ok) {
        checks.push(check(id, label, FAIL, `TCP 不可达（${origin}）: ${tcp?.error || 'connect failed'}`,
          { severity: 'major', code: 'downstream_tcp', provider: info.provider }));
        continue;
      }
      const hp = info.healthPath || '/health';
      const r = await httpOk(origin + hp, 8000);
      const st = Number(r.status || 0);
      if (r.ok) {
        checks.push(check(id, label, OK, `HTTP ${st}`, { provider: info.provider }));
      } else if (st === 404 || st === 405) {
        // 进程活着，只是没这个端点：未配置 healthPath 属正常（如 18318），配置了还给 404 大概率是写错了
        if (info.healthPath) {
          checks.push(check(id, label, WARN, `TCP 通，但配置的 healthPath ${hp} 返回 HTTP ${st}`,
            { severity: 'major', code: 'downstream_health_path', provider: info.provider }));
        } else {
          checks.push(check(id, label, WARN, `进程存活（TCP 通），无 ${hp} 端点（HTTP ${st}）`,
            { severity: 'minor', code: 'downstream_no_health', provider: info.provider }));
        }
      } else if (st === 401 || st === 403) {
        checks.push(check(id, label, WARN, `TCP 通，${hp} 需要鉴权（HTTP ${st}）`,
          { severity: 'minor', code: 'downstream_auth', provider: info.provider }));
      } else if (st >= 500) {
        checks.push(check(id, label, WARN, `TCP 通，进程自身不健康（HTTP ${st}）`,
          { severity: 'major', code: 'downstream_unhealthy', transient: true, provider: info.provider }));
      } else {
        checks.push(check(id, label, WARN, `TCP 通，HTTP 层异常（${st ? 'HTTP ' + st : r.error || '无响应'}）`,
          { severity: 'major', code: 'downstream_http_error', provider: info.provider }));
      }
    }
    if (!seen.size) checks.push(check('downstream', '本机下游', SKIP, '没有本机下游 provider'));
    return checks;
  }

  /** 账号 / 余额 / 签到状态 */
  async function checkAccounts(cfg) {
    const checks = [];
    if (!collectUiData) return [check('accounts', '账号与余额', SKIP, '未接入 ui-data')];
    let d;
    try { d = await collectUiData(); }
    catch (e) { return [check('accounts', '账号与余额', FAIL, String(e?.message || e))]; }
    const nowMs = now();

    const wb = (d.workbuddy?.accounts || []).filter((a) => a.userId);
    checks.push(check('accounts.workbuddy', 'WorkBuddy 账号', wb.length ? OK : WARN,
      wb.length ? `${wb.length} 个号，余额合计 ${wb.reduce((s, a) => s + (a.available || 0), 0)}` : '没有账号'));

    const dbAll = Array.isArray(d.doubao?.slots) ? d.doubao.slots : [];
    const db = dbAll.filter((s) => s.loggedIn);
    const dbTotal = db.reduce((s, a) => s + (a.remaining || 0), 0);
    const dbSlots = dbAll.map((s) => ({
      slot: s.slot ?? null,
      loggedIn: !!s.loggedIn,
      remaining: s.remaining != null && Number.isFinite(Number(s.remaining)) ? Number(s.remaining) : null,
      ...(s.error ? { error: String(s.error).slice(0, 120) } : {}),
    }));
    const slotDetail = dbSlots.length
      ? `（${dbSlots.map((s) => `slot${s.slot ?? '?'}:${s.loggedIn ? (s.remaining ?? '?') : '未登录'}`).join('，')}）`
      : '';
    const dbExtra = {
      doubaoSlots: dbSlots,
      ...(d.doubao?.usage ? { doubaoUsage: { days: d.doubao.usage.days, total: d.doubao.usage.total, ok: d.doubao.usage.ok, errors: d.doubao.usage.errors } } : {}),
    };
    checks.push(check('accounts.doubao', '豆包账号', db.length ? OK : WARN,
      (db.length ? `${db.length} 个已登录，积分合计 ${dbTotal}` : '没有已登录槽位') + slotDetail, dbExtra));

    const lo = (d.loomy?.accounts || []);
    const loPoints = lo.reduce((s, a) => s + (a.daily || 0) + (a.permanent || 0), 0);
    checks.push(check('accounts.loomy', 'Loomy 账号', lo.length ? (loPoints > 0 ? OK : WARN) : WARN,
      lo.length ? `${lo.length} 个号，积分合计 ${loPoints}` : '没有账号'));

    const mm = (d.minimax?.accounts || []);
    const mmCredit = mm.reduce((s, a) => s + (a.credit || 0), 0);
    const expiring = mm.filter((a) => a.expiresAt && Date.parse(a.expiresAt) - nowMs < 60 * 60 * 1000);
    checks.push(check('accounts.minimax', 'MiniMax 账号',
      mm.length ? (mmCredit > 0 ? (expiring.length ? WARN : OK) : WARN) : WARN,
      mm.length ? `${mm.length} 个号，余额合计 ${mmCredit.toFixed(1)}${expiring.length ? `，${expiring.length} 个号 1 小时内过期` : ''}` : '没有账号'));

    // 今日签到
    const today = beijingNow(nowMs).day;
    const ck = d.checkin || {};
    const ckDay = String(ck.at || '').slice(0, 10);
    const failed = (ck.queue || []).filter((x) => x.ok === false);
    if (!ck.at) checks.push(check('accounts.checkin', '今日签到', WARN, '今天还没有签到记录'));
    else if (ckDay !== today) checks.push(check('accounts.checkin', '今日签到', WARN, `最新签到是 ${ckDay}，不是今天`));
    else if (failed.length) checks.push(check('accounts.checkin', '今日签到', WARN, `${failed.length} 个签到失败：${failed.map((x) => x.label).join(', ')}`));
    else checks.push(check('accounts.checkin', '今日签到', OK, `今天已签（${String(ck.at).slice(0, 16).replace('T', ' ')}）`));

    return checks;
  }

  /** 链路条目状态（哪些被跳过） */
  function checkRoutes(cfg) {
    const checks = [];
    let routes = {};
    try { routes = describeRoutes ? describeRoutes(cfg) : {}; }
    catch (e) { return [check('routes', '路由链路', FAIL, String(e?.message || e))]; }
    const names = Object.keys(routes || {});
    if (!names.length) return [check('routes', '路由链路', WARN, '没有路由')];
    for (const name of names) {
      const entries = routes[name] || [];
      const skipped = entries.filter((e) => e.skip).map((e) => `${e.provider}(${e.skip})`);
      const usable = entries.filter((e) => !e.skip).length;
      // exhausted / outside_window 是「按预期跳过」，不算异常；占位兑底槽（placeholder）未填 key 同属预期
      const bad = entries.filter((e) => e.skip && !['exhausted', 'outside_window'].includes(e.skip)
        && !(e.skip === 'no_apiKey' && cfg.providers?.[e.provider]?.placeholder)).map((e) => `${e.provider}(${e.skip})`);
      checks.push(check(`route.${name}`, `路由 ${name}`, bad.length ? WARN : (usable ? OK : WARN),
        bad.length ? `异常跳过: ${bad.join(', ')}` : (skipped.length ? `可用 ${usable}，跳过: ${skipped.join(', ')}` : `可用 ${usable}`)));
    }
    return checks;
  }

  /** 探活结果 → 检查项（429/5xx 降为 warn，鉴权失败/不可达/模型不存在仍 fail） */
  function probeCheck(name, r) {
    if (r?.skipped) return check(`probe.${name}`, `探活 ${name}`, SKIP, r.detail || '已跳过');
    const http = Number(r?.httpStatus ?? r?.status ?? 0);
    const detail = r?.ok ? `HTTP ${r.status}，${r.ms}ms` : (r?.detail || `HTTP ${http || 0}`);
    if (r?.ok) return check(`probe.${name}`, `探活 ${name}`, OK, detail, { httpStatus: http || undefined, ms: r.ms });
    const kind = String(r?.errorKind || '');
    const cls = classifyProbeFailure(http, kind, detail);
    return check(`probe.${name}`, `探活 ${name}`, cls.status, detail, {
      httpStatus: http || undefined, errorKind: kind || undefined, severity: cls.severity, transient: cls.transient, code: cls.code,
    });
  }

  /** 真实探活：每个 provider 发一次 max_tokens=1 的请求（按 provider 并发，同 provider 多账号仍在 probeProvider 内串行） */
  async function checkProbes(cfg) {
    if (!probeProvider) return [check('probe', '上游探活', SKIP, '未启用探活')];
    const names = Object.keys(cfg?.providers || {});
    const concurrency = Math.max(1, Math.min(16, Number(cfg?.selfcheck?.probe?.concurrency) || 4));
    const timeoutMs = Math.max(1000, Number(cfg?.selfcheck?.probe?.timeoutMs) || 15000);
    const results = await mapLimit(names, concurrency, async (name) => {
      const pv = cfg.providers[name] || {};
      if (pv.placeholder && !pv.apiKey && !pv.accountsKind) {
        return check(`probe.${name}`, `探活 ${name}`, SKIP, '占位未填（placeholder）');
      }
      let r;
      try { r = await probeProvider(name, { timeoutMs }); }
      catch (e) { r = { ok: false, detail: String(e?.message || e) }; }
      return probeCheck(name, r);
    });
    return results;
  }

  /** 端到端：loopback 请求自己的 /v1/messages（内部请求不写健康状态） */
  async function checkE2e(cfg) {
    if (!e2eProbe) return [check('e2e', '端到端请求', SKIP, '未启用端到端检查')];
    let r;
    try { r = await e2eProbe({ route: cfg?.selfcheck?.e2e?.route || cfg?.defaultRoute }); }
    catch (e) { r = { ok: false, detail: String(e?.message || e) }; }
    if (r?.skip) return [check('e2e', '端到端请求', SKIP, r.detail || '已跳过')];
    if (r?.ok) return [check('e2e', '端到端请求', OK, `HTTP ${r.status || 200}，${r.ms || 0}ms`)];
    return [check('e2e', '端到端请求', FAIL, r?.detail || `HTTP ${r?.status || 0}`, {
      httpStatus: Number(r?.status || 0) || undefined,
      severity: 'major',
      transient: r?.transient === true,
      recoverableToday: r?.recoverableToday === true,
      code: r?.code || 'e2e_fail',
    })];
  }

  /** 主机侧检查（磁盘/可写/日志/state 体积/监听地址/watchdog） */
  async function collectHost(cfg) {
    if (!hostChecks) return [];
    try {
      const list = await hostChecks(cfg);
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [check('host', '主机检查', WARN, '主机检查抛错: ' + String(e?.message || e), { severity: 'minor', code: 'host_exception' })];
    }
  }

  /**
   * 自修阶段：按刚才的检查结果选择修复动作。只对「有明确修复手段」的问题动手，
   * 修不了的（缺凭据 / 上游持续 429 等）原样留给报告。
   * @returns {{repairs: object[], recheckRoutes: boolean, recheckAccounts: boolean, recheckDownstream: boolean, recheckProbes: string[]}}
   */
  async function runRepairs(cfg, checks) {
    const repairs = [];
    const out = { repairs, recheckRoutes: false, recheckAccounts: false, recheckDownstream: false, recheckProbes: [] };
    if (!repairers) return out;
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    const record = (id, action, r) => {
      const ok = !!(r && r.ok);
      repairs.push({ id, action, ok, detail: String(r?.detail || '').slice(0, 300), at: new Date(now()).toISOString() });
      return ok;
    };
    // 单个修复钩子抛错不影响其它修复：记一条失败继续
    const invoke = async (id, action, fn) => {
      let r;
      try { r = await fn(); }
      catch (e) { r = { ok: false, detail: '抛错: ' + String(e?.message || e).slice(0, 200) }; }
      return record(id, action, r);
    };

    // a) 路由里该 provider 在冷却、但探活已经通过 → 清掉过期的 provider 级冷却
    if (repairers.resetCooldown) {
      let routes = {};
      try { routes = describeRoutes ? describeRoutes(cfg) : {}; } catch {}
      const cooling = new Set();
      for (const entries of Object.values(routes)) {
        for (const e of entries || []) {
          if (e.skip === 'cooldown' || e.cooldownUntil) cooling.add(e.provider);
        }
      }
      for (const name of cooling) {
        const p = byId[`probe.${name}`];
        if (!p || p.status !== OK) continue; // 探活都没过，不清冷却
        if (await invoke(`cooldown.${name}`, 'reset-cooldown', () => repairers.resetCooldown(name))) out.recheckRoutes = true;
      }
    }

    // b) 当日耗尽标记可能误标（如并发限流 429 被当成额度用尽）→ clearExhausted 内部会绕过标记
    //    真探活一次，通了才清；真耗尽时保留标记
    if (repairers.clearExhausted) {
      const marked = new Set();
      for (const c of checks) {
        if (c.id.startsWith('probe.') && c.status === SKIP && /耗尽/.test(c.detail || '')) marked.add(c.id.slice('probe.'.length));
        if (c.id.startsWith('route.')) {
          for (const m of String(c.detail || '').matchAll(/([A-Za-z0-9_]+)\(exhausted\)/g)) marked.add(m[1]);
        }
      }
      for (const name of marked) {
        if (await invoke(`exhausted.${name}`, 'clear-exhausted', () => repairers.clearExhausted(name))) {
          out.recheckRoutes = true;
          out.recheckProbes.push(name);
        }
      }
    }

    // c) 今日签到缺失 / 有失败 → 重跑签到脚本
    if (repairers.runCheckin) {
      const ck = byId['accounts.checkin'];
      if (ck && ck.status !== OK) {
        if (await invoke('checkin', 'run-checkin', () => repairers.runCheckin())) out.recheckAccounts = true;
      }
    }

    // d) 账号 token 临期（即将过期）→ 触发刷新
    if (repairers.refreshTokens) {
      const mm = byId['accounts.minimax'];
      if (mm && mm.status === WARN && /过期/.test(mm.detail || '')) {
        if (await invoke('tokens.minimax', 'refresh-tokens', () => repairers.refreshTokens())) out.recheckAccounts = true;
      }
    }

    // e) 本机下游代理挂了（TCP 不可达）→ 尝试重新拉起
    if (repairers.restartDownstream) {
      for (const c of checks) {
        if (!c.id.startsWith('downstreamhttp')) continue;
        if (c.status !== FAIL) continue;
        const origin = c.id.slice('downstream'.length);
        if (await invoke(`downstream.${origin}`, 'restart-downstream', () => repairers.restartDownstream(origin))) out.recheckDownstream = true;
      }
    }

    return out;
  }

  let running = null;

  /**
   * 跑一次自检，返回结果对象（同时落盘）。
   * 并发安全：已有一次在跑时直接复用同一个 Promise，不会重复探测/重复落盘。
   * @param {{probe?: boolean, reason?: string, repair?: boolean}} [opts]
   */
  async function run(opts = {}) {
    if (running) return running;
    const p = runOnce(opts);
    running = p.finally(() => { running = null; });
    return running;
  }

  async function runOnce(opts = {}) {
    const started = Date.now();
    const ts = now();
    const day = beijingNow(ts).day;
    let cfg = {};
    let checks = [];
    try {
      cfg = getCfg();
    } catch (e) {
      checks.push(check('config', '配置', FAIL, '读取配置失败: ' + String(e?.message || e)));
      cfg = null;
    }
    if (cfg) {
      checks = checks.concat(checkConfig(cfg));
      checks = checks.concat(checkRoutes(cfg));
      checks = checks.concat(await checkDownstream(cfg));
      checks = checks.concat(await collectHost(cfg));
      checks = checks.concat(await checkAccounts(cfg));
      if (opts.probe !== false) {
        checks = checks.concat(await checkProbes(cfg));
        checks = checks.concat(await checkE2e(cfg));
      } else {
        checks.push(check('probe', '上游探活', SKIP, '本次未启用'));
        checks.push(check('e2e', '端到端请求', SKIP, '本次未启用'));
      }
    }

    // 自修阶段（opts.repair !== false 且接了 repairers 时）：修完复检受影响的项目
    let repairs = [];
    if (cfg && opts.repair !== false && repairers) {
      try {
        const rr = await runRepairs(cfg, checks);
        repairs = rr.repairs;
        if (repairs.some((r) => r.ok)) {
          const replace = (fresh) => {
            for (const nc of fresh) {
              const i = checks.findIndex((c) => c.id === nc.id);
              if (i >= 0) checks[i] = nc; else checks.push(nc);
            }
          };
          if (rr.recheckRoutes) replace(checkRoutes(cfg));
          if (rr.recheckAccounts) replace(await checkAccounts(cfg));
          if (rr.recheckDownstream) replace(await checkDownstream(cfg));
          for (const name of rr.recheckProbes) {
            let r;
            try { r = await probeProvider(name, { timeoutMs: Number(cfg?.selfcheck?.probe?.timeoutMs) || 15000 }); }
            catch (e) { r = { ok: false, detail: String(e?.message || e) }; }
            replace([probeCheck(name, r)]);
          }
        }
      } catch (e) {
        repairs.push({ id: 'repair', action: 'repair-pass', ok: false, detail: String(e?.message || e).slice(0, 200), at: new Date(now()).toISOString() });
      }
    }

    const defaultRoute = cfg?.defaultRoute || '';
    checks = checks.map((c) => decorateCheck(c, { defaultRoute }));
    const summary = buildSummary(checks);
    let routeUsability = null;
    if (cfg && getRouteUsability) {
      try { routeUsability = getRouteUsability(cfg); } catch { routeUsability = null; }
    }
    const verdict = buildVerdict({ checks, routeUsability, defaultRoute });
    const report = {
      at: new Date(ts).toISOString(),
      day,
      beijingTime: beijingNow(ts).hhmm,
      reason: opts.reason || 'manual',
      ok: summary.fail === 0,
      repaired: repairs.some((r) => r.ok),
      summary,
      verdict,
      ms: Date.now() - started,
      repairs,
      checks,
    };
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      fs.writeFileSync(fileFor(day), JSON.stringify(report, null, 2) + '\n', 'utf8');
      pruneSelfcheckFiles(stateDir, DEFAULT_KEEP_DAYS);
    } catch (e) {
      report.writeError = String(e?.message || e);
    }
    return report;
  }

  return { run, latest, due, listFiles: () => listSelfcheckFiles(stateDir) };
}

/** 探活失败分类（纯函数）：429/5xx 属临时性降为 warn；鉴权/不可达/模型不存在仍 fail */
export function classifyProbeFailure(http, kind = '', detail = '') {
  const st = Number(http) || 0;
  if (st === 429) return { status: WARN, severity: 'minor', transient: true, code: 'probe_rate_limited' };
  if (st >= 500) return { status: WARN, severity: 'major', transient: true, code: 'probe_upstream_5xx' };
  if (st === 401 || st === 402 || st === 403) return { status: FAIL, severity: 'major', transient: false, code: 'probe_auth' };
  if (kind === 'not_found' || /model[^\n]{0,40}(not\s*found|does not exist|not exist)/i.test(detail)) {
    return { status: FAIL, severity: 'major', transient: false, code: 'probe_model_missing' };
  }
  if (kind === 'timeout' || /probe_timeout|timed?\s*out/i.test(detail)) return { status: WARN, severity: 'major', transient: true, code: 'probe_timeout' };
  if (kind === 'network' || (st === 0 && /ECONN|ENOTFOUND|EAI_AGAIN|fetch failed|socket|connect/i.test(detail))) {
    return { status: FAIL, severity: 'major', transient: false, code: 'probe_unreachable' };
  }
  if (st >= 400) return { status: FAIL, severity: 'major', transient: false, code: 'probe_http_' + st };
  return { status: FAIL, severity: 'major', transient: false, code: 'probe_fail' };
}

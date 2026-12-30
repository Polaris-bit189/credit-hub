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
 *  - 检查项分四类：
 *      config     —— 配置结构自洽（链上的 provider 都存在、都有凭据、defaultRoute 有效）
 *      downstream —— 本机下游代理（workbuddy / doubao 等）是否活着
 *      accounts   —— 账号/余额/签到状态（多号是否存在、token 是否临期、今天签了没）
 *      probe      —— 真实发一次极小请求（max_tokens=1）验证上游真的能用（可关）
 *  - 检查之后是**自修阶段**（repairers 钩子，均可省）：清掉「探活已通过却还在冷却」的 provider 冷却、
 *    验证并清除误标的当日耗尽标记、重跑失败的今日签到、刷新临期 token、拉起挂掉的本机下游；
 *    修复成功后会复检受影响的项目，动作与结果记入报告的 repairs 数组（run({repair:false}) 可只检不修）。
 *  - 探活本身不污染网关健康状态（不写 cooldown / 计数），只报告事实。
 */
import fs from 'node:fs';
import path from 'node:path';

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

/**
 * @param {object} opts
 * @param {() => object} opts.getCfg          取当前配置
 * @param {(cfg: object) => object} opts.describeRoutes  取路由状态
 * @param {string} opts.stateDir              自检结果目录
 * @param {() => Promise<object>} [opts.collectUiData]  取账号/余额聚合（可省）
 * @param {(provider: string) => Promise<object>} [opts.probeProvider] 真实探活（可省）
 * @param {object} [opts.repairers] 自修钩子（均可省）：
 *   { resetCooldown(provider), clearExhausted(provider), runCheckin(), refreshTokens(), restartDownstream(origin) }
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {() => number} [opts.now]
 */
export function createSelfcheck({
  getCfg,
  describeRoutes,
  stateDir,
  collectUiData = null,
  probeProvider = null,
  repairers = null,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
} = {}) {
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
        // 占位兜底槽（placeholder）等用户自己填 key：没填不算失败，运行时也会被 no_apiKey 跳过
        if (!hasKey && !hasAccounts && !pv.placeholder) noCred.push(`${name}→${e.provider}`);
      }
    }
    if (missing.length) checks.push(check('config.providers', '链路 provider 存在', FAIL, `缺失: ${missing.join(', ')}`));
    else checks.push(check('config.providers', '链路 provider 存在', OK, '全部存在'));
    if (noCred.length) checks.push(check('config.credentials', 'provider 凭据', FAIL, `无 apiKey 且无账号文件: ${noCred.join(', ')}`));
    else checks.push(check('config.credentials', 'provider 凭据', OK, '全部有凭据'));
    return checks;
  }

  /** 本机下游代理探活（从 provider baseUrl 里挑出 127.0.0.1 的） */
  async function checkDownstream(cfg) {
    const checks = [];
    const seen = new Set();
    for (const [name, pv] of Object.entries(cfg?.providers || {})) {
      const base = String(pv?.baseUrl || '');
      if (!/^http:\/\/127\.0\.0\.1:(\d+)/.test(base)) continue;
      const origin = base.match(/^http:\/\/127\.0\.0\.1:\d+/)[0];
      if (seen.has(origin)) continue;
      seen.add(origin);
      const r = await httpOk(origin + '/health');
      checks.push(check(`downstream${origin}`, `下游 ${origin}`, r.ok ? OK : FAIL,
        r.ok ? `HTTP ${r.status}` : `HTTP ${r.status || 0} ${r.error || '不可达'}`));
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

    const db = (d.doubao?.slots || []).filter((s) => s.loggedIn);
    checks.push(check('accounts.doubao', '豆包账号', db.length ? OK : WARN,
      db.length ? `${db.length} 个已登录，积分合计 ${db.reduce((s, a) => s + (a.remaining || 0), 0)}` : '没有已登录槽位'));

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
      // exhausted / outside_window 是「按预期跳过」，不算异常；占位兜底槽（placeholder）未填 key 同属预期
      const bad = entries.filter((e) => e.skip && !['exhausted', 'outside_window'].includes(e.skip)
        && !(e.skip === 'no_apiKey' && cfg.providers?.[e.provider]?.placeholder)).map((e) => `${e.provider}(${e.skip})`);
      checks.push(check(`route.${name}`, `路由 ${name}`, bad.length ? WARN : (usable ? OK : WARN),
        bad.length ? `异常跳过: ${bad.join(', ')}` : (skipped.length ? `可用 ${usable}，跳过: ${skipped.join(', ')}` : `可用 ${usable}`)));
    }
    return checks;
  }

  /** 单个 provider 的探活检查项 */
  function probeCheck(name, r) {
    if (r?.skipped) return check(`probe.${name}`, `探活 ${name}`, SKIP, r.detail || '已跳过');
    return check(`probe.${name}`, `探活 ${name}`, r?.ok ? OK : FAIL,
      r?.ok ? `HTTP ${r.status}，${r.ms}ms` : (r?.detail || `HTTP ${r?.status || 0}`));
  }

  /** 真实探活：每个 provider 发一次 max_tokens=1 的请求 */
  async function checkProbes(cfg) {
    if (!probeProvider) return [check('probe', '上游探活', SKIP, '未启用探活')];
    const checks = [];
    for (const name of Object.keys(cfg?.providers || {})) {
      const pv = cfg.providers[name] || {};
      if (pv.placeholder && !pv.apiKey && !pv.accountsKind) {
        checks.push(check(`probe.${name}`, `探活 ${name}`, SKIP, '占位未填（placeholder）'));
        continue;
      }
      let r;
      try { r = await probeProvider(name); }
      catch (e) { r = { ok: false, detail: String(e?.message || e) }; }
      checks.push(probeCheck(name, r));
    }
    return checks;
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

    // e) 本机下游代理挂了 → 尝试重新拉起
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

  /**
   * 跑一次自检，返回结果对象（同时落盘）。
   * @param {{probe?: boolean, reason?: string}} [opts]
   */
  async function run(opts = {}) {
    const started = Date.now();
    const ts = now();
    const day = beijingNow(ts).day;
    let cfg = {};
    let checks = [];
    try {
      cfg = getCfg();
    } catch (e) {
      checks.push(check('config', '配置', FAIL, '读取配置失败: ' + String(e?.message || e)));
    }
    if (cfg) {
      checks = checks.concat(checkConfig(cfg));
      checks = checks.concat(checkRoutes(cfg));
      checks = checks.concat(await checkDownstream(cfg));
      checks = checks.concat(await checkAccounts(cfg));
      if (opts.probe !== false) checks = checks.concat(await checkProbes(cfg));
      else checks.push(check('probe', '上游探活', SKIP, '本次未启用'));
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
            try { r = await probeProvider(name); }
            catch (e) { r = { ok: false, detail: String(e?.message || e) }; }
            replace([probeCheck(name, r)]);
          }
        }
      } catch (e) {
        repairs.push({ id: 'repair', action: 'repair-pass', ok: false, detail: String(e?.message || e).slice(0, 200), at: new Date(now()).toISOString() });
      }
    }

    const summary = { ok: 0, warn: 0, fail: 0, skip: 0 };
    for (const c of checks) summary[c.status] = (summary[c.status] || 0) + 1;
    const report = {
      at: new Date(ts).toISOString(),
      day,
      beijingTime: beijingNow(ts).hhmm,
      reason: opts.reason || 'manual',
      ok: summary.fail === 0,
      repaired: repairs.some((r) => r.ok),
      summary,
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

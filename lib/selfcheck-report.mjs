/**
 * 自检报告模型（纯函数，无 I/O）：严重度定级 / 汇总 / 结论判定。
 *
 * status 保持旧的四值 ok|warn|fail|skip（旧 UI 与旧测试照旧读）；
 * 每条检查额外得到：
 *   severity  blocker | major | minor | info
 *   transient 是否临时性（429、上游 5xx 等，时间到了可能自愈）
 *   code      机器可读的原因码（供指纹、告警、LLM 工单使用）
 *   provider  相关 provider（可省）
 * 报告得到 summary（含严重度计数）与 verdict（ready|degraded|down|unknown）。
 */

export const SEVERITIES = ['blocker', 'major', 'minor', 'info'];

/** 兜底定级：producer 没显式给 severity 时按检查项 id 推 */
export function defaultSeverity(c = {}) {
  const id = String(c.id || '');
  const status = c.status || 'ok';
  if (status === 'ok' || status === 'skip') return { severity: 'info', transient: false, code: '' };

  // 配置类：结构坏 / 缺 provider / 默认路由不存在 → blocker；凭据缺失 → major
  if (id === 'config.routes' || id === 'config.defaultRoute' || id === 'config.providers') {
    return { severity: 'blocker', transient: false, code: 'config_invalid' };
  }
  if (id === 'config.credentials') return { severity: 'major', transient: false, code: 'missing_credentials' };
  if (id === 'config' || id.startsWith('config.')) return { severity: 'major', transient: false, code: 'config' };

  // 路由：异常跳过通常是冷却/无凭据，降级为 minor（blocker 级问题由 config.* 承担）
  if (id.startsWith('route.')) return { severity: status === 'fail' ? 'major' : 'minor', transient: false, code: 'route_skip' };

  // 下游：fail 只可能是 TCP 不可达（HTTP 404 已降为 warn）
  if (id.startsWith('downstream')) {
    if (status === 'fail') return { severity: 'major', transient: false, code: 'downstream_tcp' };
    return { severity: c.severity || 'minor', transient: false, code: c.code || 'downstream_http' };
  }

  // 探活：producer 按状态码/错误类型显式给 severity，这里只兜底
  if (id.startsWith('probe.')) {
    if (status === 'fail') return { severity: 'major', transient: false, code: c.code || 'probe_fail' };
    return { severity: c.severity || 'minor', transient: !!c.transient, code: c.code || 'probe_warn' };
  }

  // 账号类：余额零/未签到等 → minor
  if (id.startsWith('accounts')) return { severity: 'minor', transient: false, code: 'account' };

  // 端到端
  if (id === 'e2e' || id.startsWith('e2e.')) return { severity: 'major', transient: !!c.recoverableToday, code: 'e2e_fail' };

  // 主机类：producer 显式给 severity
  if (id.startsWith('host.')) return { severity: c.severity || (status === 'fail' ? 'major' : 'minor'), transient: false, code: c.code || 'host' };

  return { severity: status === 'fail' ? 'major' : 'minor', transient: false, code: '' };
}

/** 给一条检查补上 severity / transient / code / provider / affectsDefault */
export function decorateCheck(c, { defaultRoute = '', affectsDefault = undefined } = {}) {
  const status = c.status || 'ok';
  const d = defaultSeverity({ ...c, status });
  const severity = c.severity || d.severity;
  const out = {
    ...c,
    status,
    severity,
    transient: c.transient ?? d.transient ?? false,
  };
  if (c.code === undefined && d.code) out.code = d.code;
  if (c.provider === undefined && /^probe\.(.+)$/.test(c.id || '')) out.provider = c.id.slice('probe.'.length);
  if (out.affectsDefault === undefined) out.affectsDefault = affectsDefault === undefined ? guessAffectsDefault(c, defaultRoute) : affectsDefault;
  return out;
}

function guessAffectsDefault(c, defaultRoute) {
  if (defaultRoute && (c.id === `route.${defaultRoute}` || c.id === 'e2e' || c.id === `e2e.${defaultRoute}`)) return true;
  return false;
}

/** 汇总：旧四值计数 + 严重度计数（严重度只统计 warn/fail 项，ok/skip 不计） */
export function buildSummary(checks = []) {
  const s = { ok: 0, warn: 0, fail: 0, skip: 0, blocker: 0, major: 0, minor: 0, info: 0 };
  for (const raw of checks) {
    const c = raw.severity ? raw : decorateCheck(raw);
    if (s[c.status] !== undefined) s[c.status] += 1;
    if ((c.status === 'warn' || c.status === 'fail') && s[c.severity] !== undefined) s[c.severity] += 1;
  }
  return s;
}

const HEADLINE = {
  ready: '当前可用',
  degraded: '降级：当前不可用，今日稍后可恢复',
  down: '不可用',
  unknown: '状态未知（信息不足）',
};

/**
 * 结论判定。
 * @param {object} opts
 * @param {object[]} opts.checks 已定级的检查项
 * @param {object|null} opts.routeUsability { routes: { name: {usableNow, recoverableToday, reasons} } } 或直接是 routes 映射
 * @param {string} opts.defaultRoute
 */
export function buildVerdict({ checks = [], routeUsability = null, defaultRoute = '' } = {}) {
  const dec = checks.map((c) => decorateCheck(c, { defaultRoute }));
  const problem = (c) => c.status === 'warn' || c.status === 'fail';
  const blockers = dec.filter((c) => problem(c) && c.severity === 'blocker').map((c) => c.id);
  const majors = dec.filter((c) => problem(c) && c.severity === 'major').map((c) => c.id);

  const cfgReadFail = dec.some((c) => c.id === 'config' && c.status === 'fail');
  const e2e = dec.find((c) => c.id === 'e2e' || c.id.startsWith('e2e.')) || null;

  const routes = routeUsability
    ? (routeUsability.routes && typeof routeUsability.routes === 'object' ? routeUsability.routes : routeUsability)
    : null;
  const defU = routes ? (routes[defaultRoute] || null) : null;
  const anyUsableNow = routes ? Object.values(routes).some((u) => u && u.usableNow) : false;
  const recoverableToday = routes
    ? Object.values(routes).some((u) => u && (u.usableNow || u.recoverableToday))
    : false;

  const mk = (level, extra = {}) => ({
    level,
    usableNow: level === 'ready' ? true : !!(extra.usableNow),
    recoverableToday,
    headline: extra.headline || HEADLINE[level],
    blockers,
    majors,
  });

  if (cfgReadFail) return mk('unknown', { headline: '状态未知：读取配置失败' });
  if (blockers.length) return mk('down');

  if (e2e && e2e.status === 'fail') {
    const rec = e2e.recoverableToday === true || e2e.transient === true;
    if (rec) return mk('degraded', { headline: '降级：端到端探测失败，今日稍后可能恢复' });
    return mk('down', { headline: '不可用：端到端探测失败' });
  }

  if (!routes) return mk('unknown', { headline: '状态未知：拿不到路线状态' });

  if (defU && defU.usableNow) return mk('ready');
  if (anyUsableNow) return mk('ready', { headline: '当前可用（非默认路由）' });
  if (recoverableToday) return mk('degraded');
  return mk('down');
}

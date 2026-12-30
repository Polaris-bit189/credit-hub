/**
 * 自修动作白名单 + 受控执行器。
 *
 * 两档权限（用户定：状态类自动 / 配置类需批准）：
 *   状态类  clear_cooldown / clear_exhausted / run_checkin / refresh_tokens / restart_downstream
 *           —— 由代码执行，但每一条都带前置校验（探活通过才清冷却等），不信任模型结论。
 *   配置类  set_provider_model / set_route_chain
 *           —— 只生成「提议」，必须 UI 批准才落地；**不暴露任何 apiKey 动作**。
 *
 * 模型的输出是不可信输入：这里只做「白名单 + schema + 试跑校验」，不执行任何 shell。
 */
import { applyConfigAction, ConfigActionError } from './config-actions.mjs';
import { isExhaustible } from './failover.mjs';

export class RepairActionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'RepairActionError';
  }
}

/** 状态类动作（自动执行） */
export const STATE_ACTION_TYPES = Object.freeze([
  'clear_cooldown', 'clear_account_cooldowns', 'clear_exhausted', 'run_checkin', 'refresh_tokens', 'restart_downstream',
]);
/** 配置类动作（只生成提议） */
export const CONFIG_ACTION_TYPES = Object.freeze(['set_provider_model', 'set_route_chain', 'set_default_route']);

/** 单次计划的条数上限（防模型吐一大堆动作） */
export const MAX_ACTIONS_PER_PLAN = 8;
export const MAX_STATE_ACTIONS_PER_PLAN = 5;
export const MAX_CONFIG_PROPOSALS_PER_PLAN = 3;

/** 给 LLM 的可用动作清单（写进工单的 allowedActions） */
export function describeAllowedActions() {
  return [
    { type: 'clear_cooldown', class: 'state', args: { provider: 'provider 名' }, note: '先探活通过才清冷却' },
    { type: 'clear_account_cooldowns', class: 'state', args: { provider: 'provider 名' }, note: '清掉该 provider 下全部账号级冷却（账号全冷却导致探活不过时用）' },
    { type: 'clear_exhausted', class: 'state', args: { provider: 'provider 名' }, note: '仅当日耗尽型 provider，探活通过才清标记' },
    { type: 'run_checkin', class: 'state', args: {}, note: '重跑签到（每天最多 1 次，6 小时内已签则跳过）' },
    { type: 'refresh_tokens', class: 'state', args: { provider: '可选，仅 accountsKind=minimax' }, note: '刷新临期 token' },
    { type: 'restart_downstream', class: 'state', args: { origin: '固定表中的本机地址' }, note: '只接受已知的本机下游 origin' },
    { type: 'set_provider_model', class: 'config', args: { provider: 'provider 名', model: '模型名' }, note: '需用户批准' },
    { type: 'set_route_chain', class: 'config', args: { route: '路由名', chain: '[{provider, model?}]' }, note: '需用户批准；会保留原条目的时间窗口' },
    { type: 'set_default_route', class: 'config', args: { route: '路由名' }, note: '需用户批准；把流量切到另一个已有路由' },
  ];
}

function hasOwn(obj, key) {
  return !!obj && Object.prototype.hasOwnProperty.call(obj, key);
}

/** 取字符串参数（校验非空、长度、无控制字符） */
function str(v, field, { max = 120 } = {}) {
  if (typeof v !== 'string') throw new RepairActionError(`${field} 必须是字符串`);
  const s = v.trim();
  if (!s) throw new RepairActionError(`${field} 不能为空`);
  if (s.length > max) throw new RepairActionError(`${field} 过长`);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new RepairActionError(`${field} 含控制字符`);
  return s;
}

/** 只允许动作需要的字段（多余的丢弃，避免模型夹带东西） */
function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
}

/**
 * 校验并归一化一条动作。
 * @param {object} action 模型给出的动作对象
 * @param {object} cfg 当前配置（用于 provider/route 存在性 + 配置类试跑）
 * @param {{downstreamOrigins?: string[]}} [opts] 允许 restart 的本机 origin 集合
 * @returns {{ok: true, action: object} | {ok: false, error: string}}
 */
export function validateAction(action, cfg, opts = {}) {
  const origins = Array.isArray(opts.downstreamOrigins) ? opts.downstreamOrigins : [];
  try {
    if (!action || typeof action !== 'object' || Array.isArray(action)) return { ok: false, error: '动作必须是对象' };
    const type = String(action.type || '');
    if (!type) return { ok: false, error: '缺少 type' };
    if (type === 'set_provider_api_key') return { ok: false, error: '不允许改 apiKey' };

    if (type === 'clear_cooldown' || type === 'clear_exhausted') {
      const provider = str(action.provider, 'provider');
      if (!hasOwn(cfg?.providers, provider)) return { ok: false, error: `provider 不存在: ${provider}` };
      if (type === 'clear_exhausted') {
        const pv = cfg.providers[provider];
        if (!isExhaustible(provider, pv)) return { ok: false, error: `${provider} 不是当日耗尽型 provider` };
      }
      return { ok: true, action: { type, provider } };
    }
    if (type === 'clear_account_cooldowns') {
      const provider = str(action.provider, 'provider');
      if (!hasOwn(cfg?.providers, provider)) return { ok: false, error: `provider 不存在: ${provider}` };
      if (!cfg.providers[provider].accountsKind) return { ok: false, error: `${provider} 不是账号池 provider` };
      return { ok: true, action: { type, provider } };
    }
    if (type === 'run_checkin') {
      return { ok: true, action: { type } };
    }
    if (type === 'refresh_tokens') {
      if (action.provider === undefined) return { ok: true, action: { type } };
      const provider = str(action.provider, 'provider');
      if (!hasOwn(cfg?.providers, provider)) return { ok: false, error: `provider 不存在: ${provider}` };
      if (cfg.providers[provider].accountsKind !== 'minimax') return { ok: false, error: `${provider} 不是 minimax 账号池` };
      return { ok: true, action: { type, provider } };
    }
    if (type === 'restart_downstream') {
      const origin = str(action.origin, 'origin', { max: 200 });
      if (!origins.includes(origin)) return { ok: false, error: `origin 不在可拉起列表: ${origin}` };
      return { ok: true, action: { type, origin } };
    }
    if (type === 'set_provider_model') {
      const provider = str(action.provider, 'provider');
      const model = str(action.model, 'model');
      // 试跑：交给共享配置原语校验，不合法就不生成提议
      applyConfigAction(cfg, { type, provider, model });
      return { ok: true, action: { type, provider, model } };
    }
    if (type === 'set_route_chain') {
      const route = str(action.route, 'route');
      if (!Array.isArray(action.chain)) return { ok: false, error: 'chain 必须是数组' };
      // 只取 provider + 可选 model，其余字段交给 applyConfigAction 校验是否越界
      const chain = action.chain.map((e) => (e && typeof e === 'object' ? pick(e, ['provider', 'model']) : e));
      applyConfigAction(cfg, { type, route, chain });
      return { ok: true, action: { type, route, chain } };
    }
    if (type === 'set_default_route') {
      const route = str(action.route, 'route');
      if (!hasOwn(cfg?.routes, route)) return { ok: false, error: `route 不存在: ${route}` };
      applyConfigAction(cfg, { type, route });
      return { ok: true, action: { type, route } };
    }
    return { ok: false, error: `未知动作类型: ${type}` };
  } catch (e) {
    const msg = e instanceof ConfigActionError ? e.message : String(e?.message || e);
    return { ok: false, error: msg };
  }
}

/**
 * 校验整份计划：拆分状态类 / 配置类，超额或不合法的进 rejected。
 * @returns {{state: object[], config: object[], rejected: {action: any, reason: string}[], truncated: boolean}}
 */
export function validatePlan(rawActions, cfg, opts = {}) {
  const list = Array.isArray(rawActions) ? rawActions.slice(0, MAX_ACTIONS_PER_PLAN * 2) : [];
  const state = [];
  const config = [];
  const rejected = [];
  let truncated = false;
  for (const raw of list) {
    const picked = raw && typeof raw === 'object' ? (raw.type && 'type' in raw ? { ...raw } : raw) : raw;
    const r = validateAction(picked, cfg, opts);
    if (!r.ok) { rejected.push({ action: picked, reason: r.error }); continue; }
    if (STATE_ACTION_TYPES.includes(r.action.type)) {
      if (state.length >= MAX_STATE_ACTIONS_PER_PLAN) { truncated = true; rejected.push({ action: picked, reason: '状态动作超过单次上限' }); continue; }
      state.push(r.action);
    } else {
      if (config.length >= MAX_CONFIG_PROPOSALS_PER_PLAN) { truncated = true; rejected.push({ action: picked, reason: '配置提议超过单次上限' }); continue; }
      config.push(r.action);
    }
  }
  if (list.length > MAX_ACTIONS_PER_PLAN) { truncated = true; }
  return { state, config, rejected, truncated };
}

/**
 * 状态类动作执行器。
 * runtime 由 app.mjs 注入（便于单测）：
 *   { getCfg, probe(provider, opts), clearCooldown(provider), clearExhausted(provider),
 *     runCheckin(), refreshTokens(), restartDownstream(origin), lastCheckinAt() }
 *
 * 每条动作执行前都做「前置校验」，不信任模型结论：
 *   clear_cooldown    —— 先真探活一次，通过才清；
 *   clear_exhausted   —— 复用 repairClearExhausted（内部同样先探活）；
 *   run_checkin       —— 6 小时内已签过则跳过；
 *   refresh_tokens    —— 只对 minimax 账号池；
 *   restart_downstream—— origin 已在上层白名单校验过。
 * @returns {Promise<{ok: boolean, detail: string, action: object}>}
 */
export function createStateExecutor(runtime) {
  const {
    probe = async () => ({ ok: false, detail: '未接入探活' }),
    clearCooldown = async () => ({ ok: false, detail: '未接入清冷却' }),
    clearAccountCooldowns = async () => ({ ok: false, detail: '未接入清账号冷却' }),
    clearExhausted = async () => ({ ok: false, detail: '未接入清耗尽' }),
    runCheckin = async () => ({ ok: false, detail: '未接入签到' }),
    refreshTokens = async () => ({ ok: false, detail: '未接入 token 刷新' }),
    restartDownstream = async () => ({ ok: false, detail: '未接入重启下游' }),
    lastCheckinAt = () => null,
    now = () => Date.now(),
  } = runtime || {};

  function checkinCooldownMs() { return 6 * 60 * 60 * 1000; }

  async function execute(action) {
    const type = action?.type;
    try {
      if (type === 'clear_cooldown') {
        // 前置校验：必须先探活通过，否则「冷却中」可能就是真实故障，清了会立刻再挂一次
        const r = await probe(action.provider, { ignoreSkip: true });
        if (!(r?.ok && !r.skipped)) {
          return { ok: false, detail: `探活未通过，不清冷却: ${String(r?.detail || '').slice(0, 120)}`, action };
        }
        const c = await clearCooldown(action.provider);
        return { ok: !!(c && c.ok), detail: String(c?.detail || ''), action };
      }
      if (type === 'clear_account_cooldowns') {
        // 不做探活前置校验（账号全冷却时探活必然跳过，校验会永远卡死）；这条只清内存态冷却，不改配置
        const c = await clearAccountCooldowns(action.provider);
        return { ok: !!(c && c.ok), detail: String(c?.detail || ''), action };
      }
      if (type === 'clear_exhausted') {
        const c = await clearExhausted(action.provider);
        return { ok: !!(c && c.ok), detail: String(c?.detail || ''), action };
      }
      if (type === 'run_checkin') {
        const last = lastCheckinAt();
        if (last) {
          const t = Date.parse(last);
          if (Number.isFinite(t) && now() - t < checkinCooldownMs()) {
            return { ok: false, detail: '6 小时内已签到，跳过重复签到', action };
          }
        }
        const c = await runCheckin();
        return { ok: !!(c && c.ok), detail: String(c?.detail || ''), action };
      }
      if (type === 'refresh_tokens') {
        const c = await refreshTokens(action.provider);
        return { ok: !!(c && c.ok), detail: String(c?.detail || ''), action };
      }
      if (type === 'restart_downstream') {
        const c = await restartDownstream(action.origin);
        return { ok: !!(c && c.ok), detail: String(c?.detail || ''), action };
      }
      return { ok: false, detail: `未知或不允许的状态动作: ${type}`, action };
    } catch (e) {
      return { ok: false, detail: '执行抛错: ' + String(e?.message || e).slice(0, 200), action };
    }
  }

  return { execute };
}

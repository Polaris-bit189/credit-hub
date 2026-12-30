/**
 * 配置变更原语：把「改 config 的三件事」收在一处，供 /admin/model 与自修配置类动作共用。
 * 不改传入的 cfg（先深拷贝），返回 { draft, updated }；校验不过抛 ConfigActionError。
 *
 * 三种动作：
 *   set_provider_api_key  { provider, apiKey }  仅 admin 路由用（LLM 自修**不暴露**此动作）
 *   set_provider_model    { provider, model }
 *   set_route_chain       { route, chain:[{ provider, model? }] }
 */

import { validateConfig } from './config.mjs';

export class ConfigActionError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** 拒绝原型污染键 */
const HOSTILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

/** 字符串校验：长度 1..120，无控制字符 / 换行 */
export function safeString(v, { field, max = 120, allowEmpty = false } = {}) {
  if (typeof v !== 'string') throw new ConfigActionError(400, `${field} 必须是字符串`);
  const s = v.trim();
  if (s.length < 1 && !allowEmpty) throw new ConfigActionError(400, `${field} 不能为空`);
  if (s.length > max) throw new ConfigActionError(400, `${field} 不能超过 ${max} 字符`);
  if (/[\x00-\x1f\x7f]/.test(s)) throw new ConfigActionError(400, `${field} 含控制字符`);
  return s;
}

function checkNoHostileKeys(obj, prefix = '') {
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    // 对象字面量里的 __proto__: {...} 会变成原型而不是自有属性，Object.keys 看不到，
    // 所以除了扫自有键，还要确认原型仍是干净的 Object.prototype
    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      throw new ConfigActionError(400, `${prefix}对象原型异常，不允许`);
    }
    for (const k of Object.getOwnPropertyNames(obj)) {
      if (HOSTILE_KEYS.has(k)) throw new ConfigActionError(400, `${prefix}${k} 不允许`);
      checkNoHostileKeys(obj[k], `${prefix}${k}.`);
    }
  }
}

function setProviderApiKey(draft, action) {
  const provider = safeString(action.provider, { field: 'provider' });
  if (!hasOwn(draft.providers, provider)) throw new ConfigActionError(404, `unknown provider ${provider}`);
  const apiKey = safeString(action.apiKey, { field: 'apiKey', max: 2000 });
  draft.providers[provider].apiKey = apiKey;
  return `providers.${provider}.apiKey`;
}

function setProviderModel(draft, action) {
  const provider = safeString(action.provider, { field: 'provider' });
  if (!hasOwn(draft.providers, provider)) throw new ConfigActionError(404, `unknown provider ${provider}`);
  const model = safeString(action.model, { field: 'model' });
  draft.providers[provider].model = model;
  for (const r of Object.values(draft.routes || {})) {
    for (const e of r.chain || []) if (e.provider === provider) e.model = model;
  }
  return `provider ${provider} -> ${model}`;
}

function setDefaultRoute(draft, action) {
  const route = safeString(action.route, { field: 'route' });
  if (!hasOwn(draft.routes, route)) throw new ConfigActionError(404, 'unknown route ' + route);
  draft.defaultRoute = route;
  return `defaultRoute -> ${route}`;
}

function setRouteChain(draft, action) {
  const route = safeString(action.route, { field: 'route' });
  if (!hasOwn(draft.routes, route)) throw new ConfigActionError(404, `unknown route ${route}`);
  if (!Array.isArray(action.chain)) throw new ConfigActionError(400, 'chain 必须是数组');
  if (action.chain.length === 0) throw new ConfigActionError(400, 'chain 不能为空');
  if (action.chain.length > 8) throw new ConfigActionError(400, 'chain 不能超过 8 项');

  // 校验并归一化：每项只允许 provider + 可选 model；provider 必须存在且不重复；保留原条目的 window
  const seen = new Set();
  const newChain = [];
  const oldChain = draft.routes[route].chain || [];
  for (let i = 0; i < action.chain.length; i++) {
    const e = action.chain[i];
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw new ConfigActionError(400, `chain[${i}] 必须是对象`);
    checkNoHostileKeys(e, `chain[${i}].`);
    for (const k of Object.keys(e)) {
      if (k !== 'provider' && k !== 'model') throw new ConfigActionError(400, `chain[${i}] 只允许 provider / model`);
    }
    const provider = safeString(e.provider, { field: `chain[${i}].provider` });
    if (!hasOwn(draft.providers, provider)) throw new ConfigActionError(404, `chain[${i}] provider 不存在: ${provider}`);
    if (seen.has(provider)) throw new ConfigActionError(400, `chain 中 provider 重复: ${provider}`);
    seen.add(provider);
    const entry = { provider };
    const old = oldChain.find((x) => x.provider === provider);
    if (old && old.window) entry.window = old.window; // 不允许 LLM 改时间窗口
    if (e.model !== undefined) entry.model = safeString(e.model, { field: `chain[${i}].model` });
    else if (old?.model) entry.model = old.model;
    newChain.push(entry);
  }
  draft.routes[route].chain = newChain;
  return `route ${route} chain`;
}

/**
 * 应用一个配置动作。不修改传入的 cfg，先 structuredClone，再校验+试改，返回 { draft, updated }。
 * @param {object} cfg 当前配置
 * @param {object} action { type, ... }
 * @param {{allowApiKey?: boolean}} [opts] allowApiKey 仅 admin 路由用（默认 false，LLM 自修不暴露）
 */
export function applyConfigAction(cfg, action, opts = {}) {
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new ConfigActionError(400, 'action 必须是对象');
  }
  checkNoHostileKeys(action);
  const type = String(action.type || '');

  if (type === 'set_provider_api_key') {
    if (opts.allowApiKey !== true) throw new ConfigActionError(403, '该动作仅管理面可用');
    const draft = structuredClone(cfg);
    const updated = setProviderApiKey(draft, action);
    validateConfig(draft); // 试跑校验：不合法则不应用
    return { draft, updated };
  }
  if (type === 'set_provider_model') {
    const draft = structuredClone(cfg);
    const updated = setProviderModel(draft, action);
    validateConfig(draft);
    return { draft, updated };
  }
  if (type === 'set_route_chain') {
    const draft = structuredClone(cfg);
    const updated = setRouteChain(draft, action);
    validateConfig(draft);
    return { draft, updated };
  }
  if (type === 'set_default_route') {
    const draft = structuredClone(cfg);
    const updated = setDefaultRoute(draft, action);
    validateConfig(draft);
    return { draft, updated };
  }
  throw new ConfigActionError(400, `不支持的动作: ${type}`);
}

/** 把旧 body 形态转成动作形态（便于 handleAdminModel 复用 applyConfigAction） */
export function actionFromLegacyBody(body) {
  if (body?.apiKey !== undefined && body?.provider) {
    return { type: 'set_provider_api_key', provider: body.provider, apiKey: body.apiKey };
  }
  if (body?.provider && body?.model) {
    return { type: 'set_provider_model', provider: body.provider, model: body.model };
  }
  if (body?.route && body?.chain) {
    return { type: 'set_route_chain', route: body.route, chain: body.chain };
  }
  return null;
}

/**
 * 路由解析：把客户端请求里的 `model` 解析成一条可用的 route。
 *
 * 三种命中方式（按优先级）：
 *   1. route 名本身（`pool-main`）—— 与旧行为完全一致；
 *   2. route 声明的别名 `routes.<name>.aliases`（数组）；
 *   3. 链上某个条目的模型名（`chain[].model`）—— 客户端填真实模型名（如
 *      `deepseek-v4.1-flash`）也能落到支持它的链上，不用记 route 名；
 *   4. 逻辑模型组 `modelGroups[<name>]`（同模型改道）—— 命中时调用方用
 *      routeFromGroup 生成临时 route，客户端 model 名保持不变。
 *
 * 多个 route 都能匹配同一模型名时，按「可用条目数多 → 链上总条目多 → 配置顺序」挑，
 * 避免把请求路由到只剩一个条目的专用链上。
 *
 * 纯函数、无 I/O，便于单测。
 */

/** 收集某个 route 的别名（显式 aliases + 链上模型名），保持顺序、去重 */
export function routeAliases(route) {
  const out = [];
  const seen = new Set();
  const add = (v) => {
    const s = String(v || '').trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    out.push(s);
  };
  if (Array.isArray(route?.aliases)) route.aliases.forEach(add);
  for (const e of route?.chain || []) if (e && e.model) add(e.model);
  return out;
}

/**
 * 建立 model → route 名的索引。
 * @param {object} cfg
 * @returns {{byName: Record<string,string>, byAlias: Record<string,string[]>}}
 *   byAlias 的值按「优先顺序」排好的 route 名数组（第一个是首选）。
 */
export function buildModelIndex(cfg) {
  const routes = cfg?.routes || {};
  const byName = {};
  const byAlias = {};
  for (const name of Object.keys(routes)) byName[name] = name;
  for (const [name, route] of Object.entries(routes)) {
    for (const alias of routeAliases(route)) {
      if (alias === name) continue; // 与 route 名同名的不进 alias 表
      if (!byAlias[alias]) byAlias[alias] = [];
      if (!byAlias[alias].includes(name)) byAlias[alias].push(name);
    }
  }
  // 排序：可用条目数多者优先；同分按链长；再按配置顺序（Object.keys 顺序稳定）
  const order = Object.keys(routes);
  for (const alias of Object.keys(byAlias)) {
    byAlias[alias].sort((a, b) => {
      const ra = routes[a], rb = routes[b];
      const ca = (ra?.chain || []).length, cb = (rb?.chain || []).length;
      if (ca !== cb) return cb - ca;
      return order.indexOf(a) - order.indexOf(b);
    });
  }
  return { byName, byAlias };
}

/**
 * 解析请求的 model 字段。
 * @param {object} cfg
 * @param {string} requested 客户端传的 model
 * @param {{skip?: Record<string,string>}} [opts] skip：可选，alias 命中多个 route 时优先挑没有 skip 的
 * @returns {{routeName: string, matchedBy: 'route'|'alias'|'model'|'default', candidates?: string[]}}
 */
export function resolveModelRoute(cfg, requested, opts = {}) {
  const routes = cfg?.routes || {};
  const model = String(requested || '').trim();
  if (model && routes[model]) return { routeName: model, matchedBy: 'route' };
  // 逻辑模型组（同模型改道）：请求名就是逻辑模型名，返回它作为「临时 route 名」
  if (model && cfg?.modelGroups && Object.prototype.hasOwnProperty.call(cfg.modelGroups, model)) {
    return { routeName: model, matchedBy: 'model-group' };
  }

  const { byAlias } = buildModelIndex(cfg);
  const candidates = model ? (byAlias[model] || []) : [];
  if (candidates.length) {
    // 有 skip 信息时优先挑没被跳过的候选；都跳过了就保持原序（由 planAttempts 兜底）
    let picked = candidates[0];
    if (opts.skip && typeof opts.skip === 'object') {
      const clean = candidates.find((n) => !opts.skip[n]);
      if (clean) picked = clean;
    }
    return { routeName: picked, matchedBy: 'alias', candidates };
  }
  return { routeName: cfg?.defaultRoute, matchedBy: 'default' };
}

/** 给 /v1/models 用：route 名 + 别名（别名带 owned_by 说明来自哪条 route） */
export function listModelEntries(cfg) {
  const out = [];
  for (const [name, route] of Object.entries(cfg?.routes || {})) {
    out.push({ id: name, object: 'model', display_name: `额度池 · ${route.description || name}`, created: 0, owned_by: 'credit-hub' });
  }
  const { byAlias } = buildModelIndex(cfg);
  for (const [alias, names] of Object.entries(byAlias)) {
    out.push({ id: alias, object: 'model', display_name: `模型别名 · ${alias} → ${names[0]}`, created: 0, owned_by: 'credit-hub-alias', route: names[0] });
  }
  // 逻辑模型组（同模型改道）：每个组暴露一个可请求的模型 id
  for (const [name, list] of Object.entries(cfg?.modelGroups || {})) {
    const n = Array.isArray(list) ? list.length : 0;
    out.push({ id: name, object: 'model', display_name: `模型组 · ${name}（${n} 个 provider）`, created: 0, owned_by: 'credit-hub-model-group' });
  }
  return out;
}

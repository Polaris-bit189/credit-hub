/**
 * 路由解析：把客户端请求里的 `model` 解析成一条可用的 route。
 *
 * 命中方式（按优先级）：
 *   1. route 名本身（`pool-main`）—— 与旧行为完全一致；
 *   2. 逻辑模型组 `modelGroups[<name>]`（同模型改道）—— 命中时调用方用
 *      routeFromGroup 生成临时 route，客户端 model 名保持不变；
 *   3. 精确别名 `routes.<name>.aliases`（含链上 `chain[].model`）；
 *   4. 通配别名：aliases 里带 `*` 的模式（如 `claude-sonnet-*`）—— 精确命中永远优先于通配；
 *   5. 未知 → defaultRoute。
 *
 * 多个 route 都能匹配同一模型名时，按「可用条目数多 → 链上总条目多 → 配置顺序」挑，
 * 避免把请求路由到只剩一个条目的专用链上。
 *
 * 纯函数、无 I/O，便于单测。
 */

/** 把通配模式（只支持 `*`）转成 RegExp；无 `*` 返回 null */
export function wildcardToRegExp(pattern) {
  const p = String(pattern || '');
  if (!p.includes('*')) return null;
  const esc = p.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp('^' + esc + '$');
}

/** 判断 model 是否匹配通配模式；无 `*` 时只做精确比较 */
export function matchWildcard(pattern, model) {
  const re = wildcardToRegExp(pattern);
  if (!re) return String(pattern) === String(model);
  return re.test(String(model || ''));
}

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
 * @param {{skip?: Record<string,string>, apiKey?: string}} [opts]
 *   skip：alias 命中多个 route 时优先挑没有 skip 的
 *   apiKey：若 cfg.keyModels[apiKey] 里有该 model 的映射，优先用它（per-key 模型映射）
 * @returns {{routeName: string, matchedBy: 'key'|'route'|'alias'|'wildcard'|'model-group'|'default', candidates?: string[]}}
 */
export function resolveModelRoute(cfg, requested, opts = {}) {
  const routes = cfg?.routes || {};
  const model = String(requested || '').trim();
  // per-key 模型映射：同一个 model 名，不同 API key 可以落到不同 route（付费/免费用户各走各的链）
  if (model && opts.apiKey && cfg?.keyModels && typeof cfg.keyModels === 'object') {
    const map = cfg.keyModels[opts.apiKey];
    if (map && typeof map === 'object') {
      const mapped = map[model];
      if (mapped && routes[mapped]) return { routeName: mapped, matchedBy: 'key' };
    }
  }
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
  // 通配别名：精确命中优先（上面已查完），这里只匹配带 `*` 的 alias 模式。
  // 例如 routes 里写 aliases: ["claude-sonnet-*"] 就能接住 Claude Code 发的完整模型名。
  if (model) {
    const wild = [];
    for (const [alias, names] of Object.entries(byAlias)) {
      if (!alias.includes('*')) continue;
      if (matchWildcard(alias, model)) for (const n of names) if (!wild.includes(n)) wild.push(n);
    }
    if (wild.length) {
      let picked = wild[0];
      if (opts.skip && typeof opts.skip === 'object') {
        const clean = wild.find((n) => !opts.skip[n]);
        if (clean) picked = clean;
      }
      return { routeName: picked, matchedBy: 'wildcard', candidates: wild };
    }
  }
  return { routeName: cfg?.defaultRoute, matchedBy: 'default' };
}

/**
 * 合并两个 capabilities 对象（供 route 级 + provider 级合并）：
 * 布尔取或（任一 provider 支持就算支持）；数组取并集（保序去重，如 strengths）；
 * 数字默认取最大（如 maxContext），但 `price` 取最小（route 会优先用链上最便宜的）；
 * 字符串保留先出现的非空值。
 */
export function mergeCapabilities(a, b) {
  const out = { ...(a && typeof a === 'object' ? a : {}) };
  for (const [k, v] of Object.entries(b && typeof b === 'object' ? b : {})) {
    const prev = out[k];
    if (typeof v === 'boolean') out[k] = (typeof prev === 'boolean' ? prev : false) || v;
    else if (Array.isArray(v)) {
      const base = Array.isArray(prev) ? prev : [];
      const merged = [...base];
      for (const item of v) if (!merged.includes(item)) merged.push(item);
      out[k] = merged;
    }
    else if (typeof v === 'number') {
      if (k === 'price') out[k] = Math.min(Number.isFinite(prev) ? prev : Infinity, v);
      else out[k] = Math.max(Number.isFinite(prev) ? prev : -Infinity, v);
    }
    else if (typeof v === 'string') { if (!prev) out[k] = v; }
    else out[k] = v;
  }
  return out;
}

/** 一条 route 的 capabilities：route 自声明的 + 链上各 provider 的（布尔取或 / 数字取大） */
export function capabilitiesForRoute(cfg, route) {
  let caps = {};
  if (route && typeof route.capabilities === 'object') caps = mergeCapabilities(caps, route.capabilities);
  for (const e of route?.chain || []) {
    const pv = cfg?.providers?.[e.provider];
    if (pv && typeof pv.capabilities === 'object') caps = mergeCapabilities(caps, pv.capabilities);
  }
  return caps;
}

/** 一个 modelGroup 的 capabilities：组内各条目 provider 的并集 */
export function capabilitiesForGroup(cfg, name) {
  const list = Array.isArray(cfg?.modelGroups?.[name]) ? cfg.modelGroups[name] : [];
  let caps = {};
  for (const e of list) {
    const pv = cfg?.providers?.[e.provider];
    if (pv && typeof pv.capabilities === 'object') caps = mergeCapabilities(caps, pv.capabilities);
  }
  return caps;
}

/** 给 /v1/models 用：route 名 + 别名 + 模型组（各自带 capabilities 能力元数据） */
export function listModelEntries(cfg) {
  const out = [];
  for (const [name, route] of Object.entries(cfg?.routes || {})) {
    const caps = capabilitiesForRoute(cfg, route);
    const entry = { id: name, object: 'model', display_name: `额度池 · ${route.description || name}`, created: 0, owned_by: 'credit-hub' };
    if (Object.keys(caps).length) entry.capabilities = caps;
    out.push(entry);
  }
  const { byAlias } = buildModelIndex(cfg);
  for (const [alias, names] of Object.entries(byAlias)) {
    const route = cfg?.routes?.[names[0]];
    const caps = route ? capabilitiesForRoute(cfg, route) : {};
    const entry = { id: alias, object: 'model', display_name: `模型别名 · ${alias} → ${names[0]}`, created: 0, owned_by: 'credit-hub-alias', route: names[0] };
    if (Object.keys(caps).length) entry.capabilities = caps;
    out.push(entry);
  }
  // 逻辑模型组（同模型改道）：每个组暴露一个可请求的模型 id
  for (const [name, list] of Object.entries(cfg?.modelGroups || {})) {
    const n = Array.isArray(list) ? list.length : 0;
    const caps = capabilitiesForGroup(cfg, name);
    const entry = { id: name, object: 'model', display_name: `模型组 · ${name}（${n} 个 provider）`, created: 0, owned_by: 'credit-hub-model-group' };
    if (Object.keys(caps).length) entry.capabilities = caps;
    out.push(entry);
  }
  // Panel（多模型互评）：每个 panel 暴露一个可请求的虚拟模型 id
  for (const [name, p] of Object.entries(cfg?.panels || {})) {
    const n = Array.isArray(p?.members) ? p.members.length : 0;
    out.push({ id: name, object: 'model', display_name: `模型面板 · ${name}（${n} 个成员）`, created: 0, owned_by: 'credit-hub-panel' });
  }
  return out;
}

/** 按能力过滤模型条目（?capability=vision 之类）：布尔能力要求为 true，字符串能力要求相等 */
export function filterEntriesByCapability(entries, capability) {
  const cap = String(capability || '').trim();
  if (!cap) return entries;
  return entries.filter((e) => {
    const v = e?.capabilities?.[cap];
    if (typeof v === 'boolean') return v === true;
    if (typeof v === 'string') return v !== '';
    return v !== undefined && v !== null && v !== false;
  });
}

/** 按擅长领域过滤（?strength=code）：entries 的 capabilities.strengths 数组包含该值 */
export function filterEntriesByStrength(entries, strength) {
  const s = String(strength || '').trim();
  if (!s) return entries;
  return entries.filter((e) => {
    const list = e?.capabilities?.strengths;
    return Array.isArray(list) && list.includes(s);
  });
}

/** 按价格上限过滤（?maxPrice=0.01）：capabilities.price <= 给定值；无 price 的条目不命中 */
export function filterEntriesByMaxPrice(entries, maxPrice) {
  if (maxPrice === '' || maxPrice === null || maxPrice === undefined) return entries;
  const p = Number(maxPrice);
  if (!Number.isFinite(p)) return entries;
  return entries.filter((e) => {
    const v = e?.capabilities?.price;
    return typeof v === 'number' && Number.isFinite(v) && v <= p;
  });
}

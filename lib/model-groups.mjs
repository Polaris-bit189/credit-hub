/**
 * 同模型改道（modelGroups）：把「同一个逻辑模型」在不同 provider 上的条目归成一组。
 *
 * 目的：客户端永远只看到逻辑模型名（如 `deepseek-v4.1-flash`）；某家额度用尽/限流时
 * 网关在组内换 provider 继续，客户端看到的 model 名不变（上下文缓存、模型选择器、日志都稳定）。
 *
 * config.modelGroups 形状：
 *   "deepseek-v4.1-flash": [
 *     { "provider": "ginka_free", "model": "deepseek-v4.1-flash-1214", "window": ["08:30","23:00"] },
 *     { "provider": "loomy", "model": "deepseek-v4.1-flash-1214" },
 *     { "provider": "workbuddy", "model": "deepseek-v4.1-flash" },
 *     { "provider": "doubao", "model": "person-deepseek-v4-1-flash-261017" }
 *   ]
 *
 * 纯函数、无 I/O，便于单测。
 */

/** 某个逻辑模型名是否在 modelGroups 里 */
export function isModelGroup(cfg, name) {
  return !!(cfg?.modelGroups && Object.prototype.hasOwnProperty.call(cfg.modelGroups, String(name || '')));
}

/** 取某个逻辑模型的候选条目（浅拷贝，避免调用方改到配置对象） */
export function groupEntries(cfg, name) {
  const list = cfg?.modelGroups?.[String(name || '')];
  if (!Array.isArray(list)) return [];
  return list.filter((e) => e && typeof e.provider === 'string').map((e) => ({ ...e }));
}

/** 把 modelGroups 展开成临时 route（用于 planAttempts / describeRoutes） */
export function routeFromGroup(name, entries) {
  return { description: `模型组 ${name}`, chain: Array.isArray(entries) ? entries : [], strategy: undefined };
}

/**
 * 配置存储：读盘带 mtime 缓存（配置改动无需重启即生效），写盘原子化（tmp + rename）。
 * 只负责 I/O 与基本校验，不做业务解释。
 */
import fs from 'node:fs';

export function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('config 根必须是对象');
  if (!cfg.routes || typeof cfg.routes !== 'object') throw new Error('config 缺少 routes');
  for (const [name, route] of Object.entries(cfg.routes)) {
    if (!route || !Array.isArray(route.chain)) throw new Error(`routes.${name}.chain 必须是数组`);
    for (const entry of route.chain) {
      if (!entry || typeof entry.provider !== 'string') throw new Error(`routes.${name}.chain 里有缺少 provider 的条目`);
    }
  }
  if (cfg.defaultRoute && !cfg.routes[cfg.defaultRoute]) {
    throw new Error(`defaultRoute "${cfg.defaultRoute}" 不在 routes 里`);
  }
  if (cfg.timeouts && typeof cfg.timeouts === 'object') {
    for (const k of ['headersMs', 'idleMs']) {
      if (cfg.timeouts[k] !== undefined && !(Number.isFinite(cfg.timeouts[k]) && cfg.timeouts[k] >= 0)) {
        throw new Error(`timeouts.${k} 必须是非负数字`);
      }
    }
  }
  if (cfg.usage !== undefined) {
    if (!cfg.usage || typeof cfg.usage !== 'object' || Array.isArray(cfg.usage)) {
      throw new Error('usage 必须是对象');
    }
    if (cfg.usage.retentionDays !== undefined && !(Number.isFinite(cfg.usage.retentionDays) && cfg.usage.retentionDays >= 0)) {
      throw new Error('usage.retentionDays 必须是非负数字（0 = 不清理）');
    }
    if (cfg.usage.balancePollMs !== undefined && !(Number.isFinite(cfg.usage.balancePollMs) && cfg.usage.balancePollMs >= 0)) {
      throw new Error('usage.balancePollMs 必须是非负数字（0 = 关闭余额快照采集）');
    }
  }
  return cfg;
}

/**
 * @param {string} configPath
 * @returns {{load: () => object, save: (cfg: object) => void, update: (fn: (draft:object)=>void) => object, path: string}}
 */
export function createConfigStore(configPath) {
  let cached = null;
  let cachedStamp = '';
  const listeners = [];

  function load() {
    let st;
    try {
      st = fs.statSync(configPath);
    } catch (e) {
      throw new Error(`读取配置失败: ${e.message}`);
    }
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (cached && stamp === cachedStamp) return cached;
    const cfg = validateConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
    cached = cfg;
    cachedStamp = stamp;
    return cfg;
  }

  function notify() {
    for (const fn of listeners) {
      try { fn(); } catch {}
    }
  }

  /** 订阅配置变更（save / update 后触发），用于缓存失效等副作用；返回取消订阅函数 */
  function onChange(fn) {
    listeners.push(fn);
    return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); };
  }

  function save(cfg) {
    validateConfig(cfg);
    const tmp = `${configPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, configPath);
    cached = cfg;
    try {
      const st = fs.statSync(configPath);
      cachedStamp = `${st.mtimeMs}:${st.size}`;
    } catch {
      cachedStamp = '';
    }
    notify();
  }

  /**
   * 读-改-校验-写的事务化更新：draft 是当前配置的深拷贝，fn 改它（可抛错中止），
   * 成功后原子写盘并通知订阅方（缓存失效等），不会漏掉 notify。
   * @returns {object} 写入后的新配置
   */
  function update(fn) {
    const draft = structuredClone(load());
    fn(draft);
    save(draft);
    return draft;
  }

  return { load, save, update, onChange, path: configPath };
}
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
  return cfg;
}

/**
 * @param {string} configPath
 * @returns {{load: () => object, save: (cfg: object) => void, path: string}}
 */
export function createConfigStore(configPath) {
  let cached = null;
  let cachedStamp = '';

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
  }

  return { load, save, path: configPath };
}
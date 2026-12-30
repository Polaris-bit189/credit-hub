/**
 * 主机侧自检：磁盘空间 / 可写性 / 日志体积 / state 体积 / 监听地址 / watchdog 心跳。
 * 只报告事实，永不自动清理（state 里 619MB 是正常的 Edge profile 等数据）。
 * 所有系统调用都依赖注入，便于单测。
 */
import fs from 'node:fs';
import path from 'node:path';

const MB = 1024 * 1024;
const GB = 1024 * MB;

function check(id, label, status, detail = '', extra = {}) {
  return { id, label, status, detail: String(detail || '').slice(0, 400), ...extra };
}

function fmtBytes(n) {
  if (!Number.isFinite(n) || n < 0) return '-';
  if (n >= GB) return (n / GB).toFixed(1) + 'GB';
  if (n >= MB) return (n / MB).toFixed(0) + 'MB';
  return Math.round(n / 1024) + 'KB';
}

/** 目录体积（受时间预算限制，超时返回 {bytes, truncated:true}） */
export function dirSizeWithBudget(dir, { budgetMs = 1500, now = () => Date.now() } = {}) {
  const deadline = now() + budgetMs;
  let bytes = 0;
  let truncated = false;
  const stack = [dir];
  while (stack.length) {
    if (now() > deadline) { truncated = true; break; }
    const cur = stack.pop();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (now() > deadline) { truncated = true; break; }
      const p = path.join(cur, ent.name);
      if (ent.isSymbolicLink()) continue;
      if (ent.isDirectory()) { stack.push(p); continue; }
      try { bytes += fs.statSync(p).size; } catch {}
    }
  }
  return { bytes, truncated };
}

/** 日志体积：只统计 logs 目录里的 *.log* */
export function logSize(dir) {
  let total = 0;
  let files = 0;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/\.log(\.|$)/.test(name)) continue;
      try { total += fs.statSync(path.join(dir, name)).size; files++; } catch {}
    }
  } catch {}
  return { bytes: total, files };
}

/**
 * @param {object} opts
 * @param {string} opts.dataDir 数据根（含 logs/、state/）
 * @param {string} opts.configPath 配置文件绝对路径
 * @param {string} opts.stateDir state 目录
 * @param {string} [opts.listen] 监听地址 host:port
 * @param {string} [opts.heartbeatFile] watchdog 心跳文件
 * @param {object} [opts.deps] { statfs, pidAlive, now, sizeOf }
 */
export async function runHostChecks({ dataDir, configPath, stateDir, listen = '', heartbeatFile = '', deps = {} } = {}) {
  const checks = [];
  const now = deps.now || (() => Date.now());
  const statfs = deps.statfs || ((p) => { try { return fs.statfsSync(p); } catch { return null; } });
  const pidAlive = deps.pidAlive || ((pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } });
  const sizeOf = deps.sizeOf || ((dir) => dirSizeWithBudget(dir, { budgetMs: 1500, now }));
  const logSizeFn = deps.logSize || ((dir) => logSize(dir));

  // 1) 磁盘可用空间
  {
    const st = statfs(dataDir || '.');
    if (!st || !Number.isFinite(st.bavail) || !Number.isFinite(st.bsize)) {
      checks.push(check('host.disk', '磁盘空间', 'skip', '拿不到磁盘信息', { severity: 'info', code: 'host_disk_unknown' }));
    } else {
      const free = st.bavail * st.bsize;
      const total = (Number.isFinite(st.blocks) ? st.blocks : st.bavail) * st.bsize;
      const ratio = total > 0 ? free / total : 1;
      if (free < 512 * MB) {
        checks.push(check('host.disk', '磁盘空间', 'fail', `剩余 ${fmtBytes(free)}（低于 512MB）`,
          { severity: 'blocker', code: 'host_disk_full' }));
      } else if (free < 2 * GB || ratio < 0.05) {
        checks.push(check('host.disk', '磁盘空间', 'warn', `剩余 ${fmtBytes(free)}（${(ratio * 100).toFixed(1)}%）`,
          { severity: 'major', code: 'host_disk_low' }));
      } else {
        checks.push(check('host.disk', '磁盘空间', 'ok', `剩余 ${fmtBytes(free)}（${(ratio * 100).toFixed(1)}%）`));
      }
    }
  }

  // 2) 可写性：state 与 config 目录各写 1 字节临时文件再删
  {
    const targets = [
      { dir: stateDir, name: 'state 目录' },
      { dir: path.dirname(configPath || ''), name: 'config 目录' },
    ].filter((t) => t.dir && t.dir !== '.');
    const failed = [];
    for (const t of targets) {
      const f = path.join(t.dir, `.selfcheck-write-test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
      try {
        fs.mkdirSync(t.dir, { recursive: true });
        fs.writeFileSync(f, 'x', 'utf8');
        fs.rmSync(f, { force: true });
      } catch (e) { failed.push(`${t.name}: ${String(e?.message || e).slice(0, 80)}`); }
    }
    if (failed.length) {
      checks.push(check('host.writable', '目录可写', 'fail', failed.join(' | '), { severity: 'major', code: 'host_not_writable' }));
    } else if (targets.length) {
      checks.push(check('host.writable', '目录可写', 'ok', 'state 与 config 目录均可写'));
    }
  }

  // 3) 日志体积（只报告，不清理）
  {
    const { bytes, files } = logSizeFn(path.join(dataDir || '.', 'logs'));
    if (bytes > 200 * MB) {
      checks.push(check('host.logs', '日志体积', 'warn', `${fmtBytes(bytes)}（${files} 个文件，超过 200MB）`,
        { severity: 'major', code: 'host_logs_large' }));
    } else if (bytes > 50 * MB) {
      checks.push(check('host.logs', '日志体积', 'warn', `${fmtBytes(bytes)}（${files} 个文件，超过 50MB）`,
        { severity: 'minor', code: 'host_logs_growing' }));
    } else {
      checks.push(check('host.logs', '日志体积', 'ok', `${fmtBytes(bytes)}（${files} 个文件）`));
    }
  }

  // 4) state 体积：只报告，永不自动清理
  if (stateDir) {
    const r = sizeOf(stateDir) || { bytes: 0, truncated: false };
    const detail = `${fmtBytes(r.bytes)}${r.truncated ? '（统计超时，已截断）' : ''}，含 Edge profile 等正常数据，不自动清理`;
    if (r.bytes > 4 * GB) {
      checks.push(check('host.state', 'state 体积', 'warn', detail, { severity: 'minor', code: 'host_state_large' }));
    } else {
      checks.push(check('host.state', 'state 体积', 'ok', detail));
    }
  }

  // 5) 监听地址
  if (listen) {
    const [host, port] = String(listen).split(':');
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
    if (!loopback) {
      checks.push(check('host.port', '监听地址', 'warn', `监听 ${listen}（非 loopback，本机服务不应对外暴露）`,
        { severity: 'major', code: 'host_port_exposed' }));
    } else {
      checks.push(check('host.port', '监听地址', 'ok', `监听 ${host}:${port || ''}`));
    }
  } else {
    checks.push(check('host.port', '监听地址', 'skip', '未配置 listen', { severity: 'info' }));
  }

  // 6) watchdog 心跳
  if (!heartbeatFile) {
    checks.push(check('host.watchdog', 'watchdog 心跳', 'skip', '未配置心跳文件', { severity: 'info' }));
  } else if (!fs.existsSync(heartbeatFile)) {
    checks.push(check('host.watchdog', 'watchdog 心跳', 'skip', '心跳文件不存在（watchdog 未运行或未配置）', { severity: 'info' }));
  } else {
    let hb = null;
    try { hb = JSON.parse(fs.readFileSync(heartbeatFile, 'utf8')); } catch {}
    if (!hb || typeof hb !== 'object') {
      checks.push(check('host.watchdog', 'watchdog 心跳', 'warn', '心跳文件无法解析', { severity: 'major', code: 'host_watchdog_bad' }));
    } else {
      const ts = Number(hb.at ?? hb.ts) || (Date.parse(hb.at || '') || 0);
      const ageMs = ts ? now() - ts : NaN;
      if (Number.isFinite(ageMs) && ageMs > 120000) {
        checks.push(check('host.watchdog', 'watchdog 心跳', 'warn', `心跳超时 ${Math.round(ageMs / 1000)}s`, { severity: 'major', code: 'host_watchdog_stale' }));
      } else if (hb.pid && !pidAlive(Number(hb.pid))) {
        checks.push(check('host.watchdog', 'watchdog 心跳', 'warn', `心跳进程 PID ${hb.pid} 不存在`, { severity: 'major', code: 'host_watchdog_dead' }));
      } else {
        checks.push(check('host.watchdog', 'watchdog 心跳', 'ok', `心跳正常${hb.pid ? '（PID ' + hb.pid + '）' : ''}`));
      }
    }
  }

  return checks;
}

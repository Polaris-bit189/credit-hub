/**
 * 离线体检（`node pool.mjs --doctor`）：读 config + 账号/状态文件，输出可读结论。
 * 不监听端口、不打上游（不消耗额度），只做配置与本地状态层面的检查。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from './config.mjs';
import { skipReason } from './failover.mjs';
import { resolveModelRoute, listModelEntries } from './model-routing.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/**
 * @param {{configPath?:string, dataDir?:string, log?: (s:string)=>void}} [opts]
 * @returns {number} exit code（0 = 无 blocker；1 = 有 blocker）
 */
export function runDoctor({ configPath, dataDir, log = console.log } = {}) {
  const CONFIG_PATH = configPath || process.env.CREDIT_HUB_CONFIG || path.join(ROOT, 'config.json');
  const DATA_DIR = dataDir || process.env.CREDIT_HUB_DATA || ROOT;
  const stateDir = path.join(DATA_DIR, 'state');
  const lines = [];
  const out = (s = '') => { lines.push(s); log(s); };
  let blockers = 0;
  let warns = 0;

  out('credit-hub 体检报告（离线）');
  out('─'.repeat(48));

  // 1) 配置可读 + 校验
  let cfg = null;
  try {
    cfg = createConfigStore(CONFIG_PATH).load();
    out(`✓ 配置可读: ${CONFIG_PATH}`);
  } catch (e) {
    blockers += 1;
    out(`✗ 配置读取/校验失败: ${e.message}`);
    out(`  路径: ${CONFIG_PATH}`);
    return 1;
  }

  // 2) routes 与 provider 可用性
  const routes = cfg.routes || {};
  const routeNames = Object.keys(routes);
  out(`\n路由（${routeNames.length} 条）`);
  for (const name of routeNames) {
    const route = routes[name];
    const chain = route.chain || [];
    const entries = chain.map((e) => {
      const pv = cfg.providers?.[e.provider] || {};
      const reason = skipReason(cfg, e, {});
      return { provider: e.provider, model: e.model || pv.model || '', reason };
    });
    const usable = entries.filter((x) => !x.reason).length;
    const strat = route.strategy ? ` 策略=${route.strategy}` : '';
    const paid = route.paidOnly ? ' [paidOnly]' : '';
    out(`  ${name}: ${usable}/${entries.length} 可用${strat}${paid}`);
    for (const e of entries) {
      const mark = e.reason ? `✗ ${e.reason}` : '✓';
      out(`    - ${e.provider} (${e.model || '-'}): ${mark}`);
    }
    if (usable === 0) {
      warns += 1;
      out(`    ⚠ 路由 ${name} 当前没有任何可用条目`);
    }
  }
  if (!routeNames.includes(cfg.defaultRoute || '')) {
    blockers += 1;
    out(`\n✗ defaultRoute "${cfg.defaultRoute}" 不在 routes 里`);
  } else {
    out(`\n✓ defaultRoute = ${cfg.defaultRoute}`);
  }

  // 3) provider 凭据概览（不打印 key）
  const provs = Object.entries(cfg.providers || {});
  out(`\nProvider（${provs.length} 个）`);
  for (const [name, pv] of provs) {
    const bits = [];
    bits.push(pv.type || 'anthropic');
    if (pv.accountsKind) bits.push(`账号池(${pv.accountsKind})`);
    if (pv.apiKey) bits.push('有 key');
    else if (!pv.accountsKind) bits.push('无 key');
    if (pv.placeholder) bits.push('placeholder');
    if (pv.tier) bits.push(`tier=${pv.tier}`);
    out(`  - ${name}: ${bits.join(' · ')}`);
  }

  // 4) 模型别名 / 模型组
  const entries = listModelEntries(cfg);
  const aliases = entries.filter((e) => e.owned_by === 'credit-hub-alias').map((e) => e.id);
  const groups = entries.filter((e) => e.owned_by === 'credit-hub-model-group').map((e) => e.id);
  out(`\n模型入口：route ${routeNames.length} 个 · 别名 ${aliases.length} 个 · 模型组 ${groups.length} 个`);
  if (aliases.length) out(`  别名: ${aliases.slice(0, 20).join(', ')}${aliases.length > 20 ? ' …' : ''}`);
  if (groups.length) out(`  模型组: ${groups.join(', ')}`);

  // 5) 账号文件
  out('\n账号文件');
  for (const f of ['minimax-accounts.json', 'minimax-web-sessions.json', 'loomy-accounts.json', 'loomy-account.json']) {
    const p = path.join(stateDir, f);
    if (!fs.existsSync(p)) continue;
    const data = readJson(p, null);
    const n = Array.isArray(data) ? data.length : (data ? 1 : 0);
    out(`  - ${f}: ${n} 条`);
  }
  for (const f of ['checkin', 'selfcheck']) {
    let latest = null;
    try {
      const files = fs.readdirSync(stateDir).filter((x) => x.startsWith(f + '-')).sort();
      latest = files.at(-1) || null;
    } catch {}
    if (latest) out(`  - ${f} 最新: ${latest}`);
  }

  // 6) 多用户 key
  const keys = Array.isArray(cfg.poolApiKeys) ? cfg.poolApiKeys.filter(Boolean).length : 0;
  out(`\n鉴权：poolApiKey ${cfg.poolApiKey ? '已配置' : '缺失'}${keys ? ` + poolApiKeys ${keys} 个` : ''}`);
  if (!cfg.poolApiKey && keys === 0) {
    blockers += 1;
    out('  ✗ 没有任何可用 API key（poolApiKey / poolApiKeys 都为空）');
  }

  out('\n' + '─'.repeat(48));
  out(`结论: ${blockers ? `${blockers} 个 blocker` : '无 blocker'}${warns ? `，${warns} 个警告` : ''}`);
  return blockers ? 1 : 0;
}

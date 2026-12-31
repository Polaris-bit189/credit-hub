/**
 * 豆包 CLI 多账号 profile 管理。
 *
 * 豆包 CLI 的登录态只存放在 %USERPROFILE%\AppData\Local\doubao_cli\doubao-cli-pc-login，
 * 一个 USERPROFILE 一份登录态。为了让 ACP 通道能在多个账号间轮换，每个账号一个独立
 * USERPROFILE 目录（`cli-profiles/slot-<N>`），spawn 子进程时把 USERPROFILE 指向对应目录。
 *
 * 余额读取复用 credit.js:fetchDoubaoCredit；登录态解密复用 cli-session.js:loadCliSession。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadCliSession } from './cli-session.js';
import { fetchDoubaoCredit } from './credit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 可用 DOUBAO_PROXY_DATA 把整份数据目录（账号态 + CLi profiles）指到别处，测试时与生产隔离
export const PROFILES_ROOT = process.env.DOUBAO_PROXY_PROFILES
  || path.join(process.env.DOUBAO_PROXY_DATA || __dirname, 'cli-profiles');
const BALANCE_TTL_MS = 10 * 60 * 1000;
const balanceCache = new Map(); // slot -> { at, value }
const cooldown = new Map(); // accountKey -> untilMs
const logins = new Map(); // slot -> { child, qrPath, startedAt }

/** 统一账号键：slot 数字 → 'slot-N'；字符串（含 'default'）原样。 */
function ckey(key) {
  return typeof key === 'number' ? `slot-${key}` : String(key);
}

function slotDir(slot) {
  return path.join(PROFILES_ROOT, `slot-${slot}`);
}

/** 该 slot 的 profile 环境变量：USERPROFILE 决定 CLI 数据目录；LOCALAPPDATA 让本进程读同一份。 */
export function profileEnv(slot) {
  const root = slotDir(slot);
  const local = path.join(root, 'AppData', 'Local');
  return { ...process.env, USERPROFILE: root, LOCALAPPDATA: local };
}

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

/** 初始化 profile 目录（按 slots 数量建空目录）。 */
export function initProfiles(slotCount) {
  ensureDir(PROFILES_ROOT);
  for (let i = 1; i <= slotCount; i++) {
    ensureDir(path.join(slotDir(i), 'AppData', 'Local'));
  }
}

/** 读取 profile 登录态（同步，不触发解密以外的副作用）。 */
export function readProfile(slot) {
  try {
    const s = loadCliSession({ env: profileEnv(slot), now: Date.now() });
    if (!s || !s.cookie) return { slot, loggedIn: false, userId: null, cookie: null };
    return { slot, loggedIn: true, userId: s.userId, cookie: s.cookie };
  } catch (e) {
    return { slot, loggedIn: false, userId: null, cookie: null, error: String(e?.message || e) };
  }
}

/** 带缓存的余额读取。失败返回 null（不缓存失败）。 */
export async function readProfileBalance(slot) {
  const hit = balanceCache.get(slot);
  if (hit && Date.now() - hit.at < BALANCE_TTL_MS) return hit.value;
  const p = readProfile(slot);
  if (!p.loggedIn) return null;
  try {
    const amount = await fetchDoubaoCredit({ cookie: p.cookie, timeoutMs: 8000 });
    const value = { slot, userId: p.userId, balance: amount };
    balanceCache.set(slot, { at: Date.now(), value });
    return value;
  } catch {
    return null;
  }
}

export function clearBalanceCache(slot) {
  if (slot === undefined) balanceCache.clear();
  else balanceCache.delete(slot);
}

/** 全部 profile 状态（并发读余额），并按余额降序。 */
export async function listProfiles(slotCount) {
  const out = [];
  for (let i = 1; i <= slotCount; i++) {
    const p = readProfile(i);
    if (!p.loggedIn) {
      out.push({ slot: i, loggedIn: false, userId: null, balance: null, cooldownUntil: cooldown.get(ckey(i)) || null });
      continue;
    }
    const b = await readProfileBalance(i);
    out.push({
      slot: i, loggedIn: true, userId: p.userId,
      balance: b ? b.balance : null,
      cooldownUntil: cooldown.get(ckey(i)) || null,
    });
  }
  return out;
}

/** 默认 profile（不覆盖 USERPROFILE/LOCALAPPDATA，即系统当前登录的豆包 CLI 账号）。 */
export function readDefaultProfile() {
  try {
    const s = loadCliSession({ env: process.env, now: Date.now() });
    if (!s || !s.cookie) return { key: 'default', loggedIn: false, userId: null, cookie: null };
    return { key: 'default', loggedIn: true, userId: s.userId, cookie: s.cookie };
  } catch (e) {
    return { key: 'default', loggedIn: false, userId: null, cookie: null, error: String(e?.message || e) };
  }
}

/** 默认 profile 的余额（带缓存）。 */
export async function readDefaultBalance(cookie) {
  const hit = balanceCache.get('default');
  if (hit && Date.now() - hit.at < BALANCE_TTL_MS) return hit.value;
  try {
    const amount = await fetchDoubaoCredit({ cookie, timeoutMs: 8000 });
    const value = { slot: 'default', balance: amount };
    balanceCache.set('default', { at: Date.now(), value });
    return value;
  } catch {
    return null;
  }
}

/**
 * ACP 多账号候选：默认 profile（当前登录账号）+ 各 slot 独立 profile，已登录的才返回。
 * 每项：{ key: 'default' | 'slot-N', env: 传给子进程的环境变量（default 不覆盖）, userId, balance, cooldownUntil }
 */
export async function listAcpAccounts(slotCount) {
  const out = [];
  const d = readDefaultProfile();
  if (d.loggedIn) {
    const b = await readDefaultBalance(d.cookie);
    out.push({
      key: 'default', env: undefined, loggedIn: true, userId: d.userId,
      balance: b ? b.balance : null, cooldownUntil: cooldown.get('default') || null,
    });
  }
  const rows = await Promise.all(Array.from({ length: slotCount }, (_, idx) => idx + 1).map(async (i) => {
    const p = readProfile(i);
    if (!p.loggedIn) return null;
    const b = await readProfileBalance(i);
    return {
      key: ckey(i), slot: i, env: profileEnv(i), loggedIn: true, userId: p.userId,
      balance: b ? b.balance : null, cooldownUntil: cooldown.get(ckey(i)) || null,
    };
  }));
  for (const r of rows) if (r) out.push(r);
  return out;
}

/**
 * 管理页展示用的全部 CLI 账号槽状态（含未登录的 slot-1..N，便于 UI 展示扫码入口）。
 * 默认系统 profile（default）已登录时排在最前；各 slot-1..N 无论是否登录都会列出。
 */
export async function listAdminCliAccounts(slotCount) {
  const out = [];
  const d = readDefaultProfile();
  if (d.loggedIn) {
    const b = await readDefaultBalance(d.cookie);
    out.push({
      key: 'default', loggedIn: true, userId: d.userId,
      balance: b ? b.balance : null, cooldownUntil: cooldown.get('default') || null,
    });
  }
  const rows = await Promise.all(Array.from({ length: slotCount }, (_, idx) => idx + 1).map(async (i) => {
    const p = readProfile(i);
    if (!p.loggedIn) {
      return {
        key: ckey(i), slot: i, loggedIn: false, userId: null,
        balance: null, cooldownUntil: cooldown.get(ckey(i)) || null,
      };
    }
    const b = await readProfileBalance(i);
    return {
      key: ckey(i), slot: i, loggedIn: true, userId: p.userId,
      balance: b ? b.balance : null, cooldownUntil: cooldown.get(ckey(i)) || null,
    };
  }));
  for (const r of rows) out.push(r);
  return { defaultLoggedIn: !!d.loggedIn, accounts: out };
}

/** 按余额从高到低排序的已登录 profile（用于 ACP 调度）。没有余额的排最后。 */
export async function profilesByBalance(slotCount) {
  const all = await listProfiles(slotCount);
  return all
    .filter((p) => p.loggedIn)
    .sort((a, b) => (b.balance ?? -Infinity) - (a.balance ?? -Infinity));
}

export function markCooldown(slot, ms) {
  cooldown.set(ckey(slot), Date.now() + ms);
}

/** 到期时间早于现在的冷却视为无效。 */
function cooldownActive(slot) {
  const k = ckey(slot);
  const until = cooldown.get(k);
  if (!until) return false;
  if (until <= Date.now()) { cooldown.delete(k); return false; }
  return true;
}

/** 选一个当前可用的 profile：按余额降序，跳过冷却中的。 */
export async function pickProfile(slotCount) {
  const list = await profilesByBalance(slotCount);
  for (const p of list) {
    if (!cooldownActive(p.slot)) return p;
  }
  // 全都冷却中：允许用余额最高的那个（兜底）
  return list[0] || null;
}

/** 启动某 slot 的扫码登录（后台起 doubao login --qr=png），返回二维码路径。 */
export function startCliLogin(slot, cliPath) {
  const existing = logins.get(slot);
  if (existing && existing.child && !existing.child.killed && existing.child.exitCode === null) {
    return { ok: true, qrPath: existing.qrPath, already: true };
  }
  const env = profileEnv(slot);
  ensureDir(path.join(env.LOCALAPPDATA, 'doubao_cli'));
  const child = execFile(cliPath, ['login', '--qr=png'], { env, windowsHide: true });
  const entry = { child, qrPath: null, startedAt: Date.now(), slot };
  logins.set(slot, entry);
  return { ok: true, child, entry };
}

/** 读取某 slot 的 login 进程 stdout 里出现的 QR_IMAGE 路径（异步等待短暂输出）。 */
export function waitQrPath(slot, timeoutMs = 12000) {
  const entry = logins.get(slot);
  if (!entry) return Promise.resolve(null);
  if (entry.qrPath) return Promise.resolve(entry.qrPath);
  return new Promise((resolve) => {
    let acc = '';
    const timer = setTimeout(() => resolve(null), timeoutMs);
    const onData = (d) => {
      acc += String(d);
      const m = acc.match(/QR_IMAGE=(.+)/);
      if (m) {
        entry.qrPath = m[1].trim();
        clearTimeout(timer);
        resolve(entry.qrPath);
      }
    };
    entry.child.stdout?.on('data', onData);
    entry.child.on('exit', () => { clearTimeout(timer); resolve(entry.qrPath || null); });
  }).finally(() => {});
}

/** 取消某 slot 的登录进程。 */
export function cancelCliLogin(slot) {
  const entry = logins.get(slot);
  if (entry?.child) { try { entry.child.kill(); } catch {} }
  logins.delete(slot);
}

export function loginInProgress(slot) {
  const e = logins.get(slot);
  return !!(e && e.child && !e.child.killed && e.child.exitCode === null);
}

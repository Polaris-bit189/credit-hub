/**
 * MiniMax 每日签到 + 余额（读 state/minimax-accounts.json 多个账号；含 token 刷新）。
 *
 * 用到的官方接口（CN agent.minimax.cn）：
 *   GET  /minimax-cloud/api/v1/signin/status?timezone_offset=28800&is_desktop=1&client=desktop
 *   POST /minimax-cloud/api/v1/signin/claim?timezone_offset=28800&is_desktop=1&client=desktop
 *   POST /matrix/api/v1/commerce/get_membership_info      → op_credit_summary 总余额
 * 若账号 token 过期（401）或 expiring，则用 refreshToken 调 refreshMiniMaxToken 并回写。
 */
import fs from 'node:fs';
import path from 'node:path';
import { refreshMiniMaxToken, fetchMiniMaxProfile } from './minimax-auth.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const ACCT = path.join(HERE, 'state', 'minimax-accounts.json');
const AGENT = 'https://agent.minimax.cn';

function authHeaders(token) {
  return { authorization: 'Bearer ' + token, accept: 'application/json', 'content-type': 'application/json' };
}

export async function minimaxMembership(token) {
  const r = await fetch(AGENT + '/matrix/api/v1/commerce/get_membership_info', { method: 'POST', headers: authHeaders(token), body: '{}' });
  if (r.status === 401) { const e = new Error('token 失效 (401)'); e.auth = true; throw e; }
  const j = await r.json().catch(() => ({}));
  const s = j?.op_credit_summary || {};
  return { total: Number(s.total_remaining_amount ?? j?.total_remains_credit ?? 0), raw: j };
}

export async function minimaxStatus(token) {
  const r = await fetch(AGENT + '/minimax-cloud/api/v1/signin/status?timezone_offset=28800&is_desktop=1&client=desktop', { headers: authHeaders(token) });
  if (r.status === 401) { const e = new Error('token 失效 (401)'); e.auth = true; throw e; }
  const j = await r.json().catch(() => ({}));
  const days = j?.data?.days || [];
  const today = days.find((d) => d.is_today) || null;
  return { today, raw: j };
}

export async function minimaxClaim(token) {
  const r = await fetch(AGENT + '/minimax-cloud/api/v1/signin/claim?timezone_offset=28800&is_desktop=1&client=desktop', { method: 'POST', headers: authHeaders(token), body: '{}' });
  const j = await r.json().catch(() => ({}));
  const d = j?.data || {};
  return { claimResult: d.claim_result, points: d.points, dayNo: d.day_no, raw: j };
}

/** 对单个号执行「查状态 → 未领就 claim → 查余额」；401 时尝试 refresh 重试 */
export async function checkinOne(acct) {
  let token = acct.accessToken;
  let refreshed = false;
  const run = async () => {
    const st = await minimaxStatus(token);
    const today = st.today || {};
    if (today.status === 3) return { ok: true, skipped: '今日已签', points: today.points };
    if (today.status !== 1 && today.status !== 2) return { ok: true, skipped: '无可领活动', status: today.status };
    const c = await minimaxClaim(token);
    if (c.claimResult === 2) return { ok: true, skipped: '今日已签', points: c.points };
    if (!c.claimResult) return { ok: false, msg: 'claim 失败' };
    return { ok: true, points: c.points, day_no: c.dayNo, msg: '签到成功' };
  };
  let res;
  try { res = await run(); }
  catch (e) {
    if (!e.auth || !acct.refreshToken) return { ok: false, msg: e.message };
    const r = await refreshMiniMaxToken(acct.refreshToken);
    token = r.accessToken; refreshed = true;
    acct.accessToken = r.accessToken; acct.refreshToken = r.refreshToken || acct.refreshToken;
    acct.expiresAt = new Date(Date.now() + r.expiresIn * 1000).toISOString();
    res = await run();
  }
  let credit = null;
  try { credit = (await minimaxMembership(token)).total; } catch { /* 忽略 */ }
  return { ...res, credit, refreshed };
}

async function main() {
  if (!fs.existsSync(ACCT)) { console.log('no minimax account file'); return; }
  const arr = JSON.parse(fs.readFileSync(ACCT, 'utf8'));
  let dirty = false;
  for (const a of arr) {
    try {
      const r = await checkinOne(a);
      if (r.refreshed) dirty = true;
      console.log(a.uid, a.name, JSON.stringify(r));
    } catch (e) { console.log(a.uid, a.name, 'ERR', e.message); }
  }
  if (dirty) fs.writeFileSync(ACCT, JSON.stringify(arr, null, 2) + '\n', 'utf8');
}

if (process.argv[1] && /minimax-checkin\.mjs$/.test(process.argv[1])) await main();

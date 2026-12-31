#!/usr/bin/env node
/**
 * 豆包每日签到（两个账号槽都跑）—— 供 checkin.py / 手动调用
 *
 * 用 headless Edge 打开官方活动页，由页面自己的 JS/签名完成“立即签到”。
 * 输出一行 JSON： {"at": "...", "slots": [{"slot":1,"ok":true,"state":"signed","credit":400}, ...]}
 * 参数 --dry-run 只查状态不点击。
 */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createDirectAuth } from './direct-auth.js';
import { runBrowserCheckin } from './checkin-browser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DOUBAO_PROXY_DATA || __dirname;
const CONFIG_PATH = process.env.DOUBAO_PROXY_CONFIG || path.join(__dirname, 'doubao-config.json');
const isolated = !!process.env.DOUBAO_PROXY_DATA;
let SLOT_COUNT = Number(process.env.DOUBAO_SLOTS || 0);
if (!SLOT_COUNT) {
  try { SLOT_COUNT = Number(JSON.parse(readFileSync(CONFIG_PATH, 'utf8')).slots) || 2; } catch { SLOT_COUNT = 2; }
}
const dryRun = process.argv.includes('--dry-run');
const slots = [];

for (let i = 1; i <= SLOT_COUNT; i++) {
  const auth = createDirectAuth({
    statePath: path.join(DATA_DIR, `doubao-auth-${i}.json`),
    getConfig: () => ({ checkinCookie: '' }),
    ...(isolated ? { discoverCookie: async () => undefined, loadCliSession: () => undefined, queryCliDevice: () => undefined } : {}),
  });
  let cookie = '';
  try { cookie = await auth.resolveCookie(); } catch {}
  if (!cookie) {
    slots.push({ slot: i, ok: false, state: 'no_login', message: '未登录' });
    continue;
  }
  try {
    const r = await runBrowserCheckin(cookie, { dryRun, timeoutMs: 180000 });
    const ok = r.state === 'signed' || r.state === 'already';
    slots.push({
      slot: i,
      ok,
      state: r.state,
      credit: r.credit ?? null,
      continuousDays: r.continuousDays ?? 0,
      message: r.state === 'signed' ? `签到成功 +${r.credit ?? '?'}` : (r.state === 'already' ? '今日已签' : (r.state === 'pending' ? '待签（未点击）' : r.state)),
    });
  } catch (e) {
    slots.push({ slot: i, ok: false, state: 'error', message: String(e?.message || e).slice(0, 200) });
  }
}

console.log(JSON.stringify({ at: new Date().toISOString(), slots }));

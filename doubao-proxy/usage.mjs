/**
 * 豆包请求用量账本：按北京时间日期追加 JSONL，按天/渠道/模型/账号汇总。
 *
 * 记录字段固定（只增不改）：at, channel, ok, status, model, account, durationMs, ttftMs,
 * inputTokens, outputTokens, reuse, stream。统计/写盘失败一律吞掉，不影响主请求。
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

export const USAGE_FILE_RE = /^doubao-usage-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const RECORD_FIELDS = ['channel', 'ok', 'status', 'model', 'account', 'durationMs', 'ttftMs', 'inputTokens', 'outputTokens', 'reuse', 'stream'];

export function usageDay(nowMs = Date.now()) {
  return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function emptyBucket() {
  return { requests: 0, ok: 0, errors: 0 };
}

export function createUsageLog({ dataDir, now = () => Date.now(), retentionDays = 30 } = {}) {
  const dir = join(dataDir, 'usage');
  let lastPruneDay = '';

  function prune(day) {
    if (day === lastPruneDay) return;
    lastPruneDay = day;
    if (!(retentionDays > 0)) return;
    let names = [];
    try { names = readdirSync(dir); } catch { return; }
    const cutoff = usageDay(now() - retentionDays * DAY_MS);
    for (const name of names) {
      const m = USAGE_FILE_RE.exec(name);
      if (m && m[1] < cutoff) {
        try { unlinkSync(join(dir, name)); } catch { /* 忽略清理失败 */ }
      }
    }
  }

  function record(entry = {}) {
    try {
      mkdirSync(dir, { recursive: true });
      const at = num(entry.at) ?? now();
      const day = usageDay(at);
      const rec = { at: new Date(at).toISOString() };
      for (const key of RECORD_FIELDS) rec[key] = entry[key] === undefined ? null : entry[key];
      rec.ok = rec.ok === true;
      appendFileSync(join(dir, `doubao-usage-${day}.jsonl`), JSON.stringify(rec) + '\n', 'utf8');
      prune(day);
    } catch { /* 统计失败不能影响主流程 */ }
  }

  function summary({ days = 7 } = {}) {
    const raw = Number(days);
    const span = Number.isFinite(raw) ? Math.max(1, Math.min(90, Math.floor(raw))) : 7;
    const sinceDay = usageDay(now() - (span - 1) * DAY_MS);
    const out = {
      days: span, sinceDay, total: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0,
      avgDurationMs: 0, avgTtftMs: 0,
      // 维度桶用无原型对象，避免 __proto__/constructor/toString 等 key 触发原型链碰撞
      byDay: Object.create(null), byChannel: Object.create(null), byModel: Object.create(null), byAccount: Object.create(null),
    };
    let durSum = 0, durCount = 0, ttftSum = 0, ttftCount = 0;
    let names = [];
    try { names = readdirSync(dir).sort(); } catch { return out; }
    for (const name of names) {
      const m = USAGE_FILE_RE.exec(name);
      if (!m || m[1] < sinceDay) continue;
      let text = '';
      try { text = readFileSync(join(dir, name), 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec || typeof rec !== 'object') continue;
        let day = m[1];
        const atMs = Date.parse(rec.at);
        if (Number.isFinite(atMs)) day = usageDay(atMs);
        const ok = rec.ok === true;
        const input = num(rec.inputTokens);
        const output = num(rec.outputTokens);
        const dur = num(rec.durationMs);
        const ttft = num(rec.ttftMs);
        out.total += 1;
        out.ok += ok ? 1 : 0;
        out.errors += ok ? 0 : 1;
        if (input !== null) out.inputTokens += input;
        if (output !== null) out.outputTokens += output;
        if (dur !== null) { durSum += dur; durCount += 1; }
        if (ttft !== null) { ttftSum += ttft; ttftCount += 1; }
        const bd = out.byDay[day] || (out.byDay[day] = { requests: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0 });
        bd.requests += 1; bd.ok += ok ? 1 : 0; bd.errors += ok ? 0 : 1;
        if (input !== null) bd.inputTokens += input;
        if (output !== null) bd.outputTokens += output;
        const channel = String(rec.channel || 'unknown');
        const bc = out.byChannel[channel] || (out.byChannel[channel] = emptyBucket());
        bc.requests += 1; bc.ok += ok ? 1 : 0; bc.errors += ok ? 0 : 1;
        const model = String(rec.model || 'unknown');
        const bm = out.byModel[model] || (out.byModel[model] = { requests: 0, ok: 0, errors: 0, inputTokens: 0, outputTokens: 0, avgDurationMs: 0, _durSum: 0, _durCount: 0 });
        bm.requests += 1; bm.ok += ok ? 1 : 0; bm.errors += ok ? 0 : 1;
        if (input !== null) bm.inputTokens += input;
        if (output !== null) bm.outputTokens += output;
        bm._durSum += dur ?? 0;
        bm._durCount += dur !== null ? 1 : 0;
        const account = String(rec.account || 'unknown');
        const ba = out.byAccount[account] || (out.byAccount[account] = emptyBucket());
        ba.requests += 1; ba.ok += ok ? 1 : 0; ba.errors += ok ? 0 : 1;
      }
    }
    out.avgDurationMs = durCount ? Math.round(durSum / durCount) : 0;
    out.avgTtftMs = ttftCount ? Math.round(ttftSum / ttftCount) : 0;
    for (const bm of Object.values(out.byModel)) {
      bm.avgDurationMs = bm._durCount ? Math.round(bm._durSum / bm._durCount) : 0;
      delete bm._durSum;
      delete bm._durCount;
    }
    return out;
  }

  return { record, summary, dir };
}

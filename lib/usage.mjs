/**
 * 用法用量账本 + 聚合：每次经过 pool 的 /v1/messages 请求收尾写一行 JSONL（北京时间按天分文件）。
 *
 * 记录字段（只增不改）：
 *   at(ms) iso route requestedModel provider model account stream ok status outcome
 *   inputTokens outputTokens cacheReadTokens cacheWriteTokens totalTokens
 *   estimatedInputTokens usageMissing elapsedMs ttftMs errorKind error
 *
 * 口径：
 *   - Anthropic：input_tokens 不含缓存；total = input + output + cacheRead + cacheWrite
 *   - OpenAI：prompt_tokens 含缓存命中；total = prompt + completion
 */
import fs from 'node:fs';
import path from 'node:path';

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const USAGE_FILE_RE = /^usage-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DEFAULT_RETENTION_DAYS = 90;

/** 各家积分单位不同：只按上游分别展示，不做跨上游合计 */
export const PROVIDER_CREDIT_UNITS = Object.freeze({
  workbuddy: 'credits',
  doubao: '积分',
  loomy: '积分',
  minimax: '积分',
});

export function creditUnitForProvider(provider, pv = null) {
  if (pv && typeof pv.creditUnit === 'string' && pv.creditUnit.trim()) return pv.creditUnit.trim();
  return PROVIDER_CREDIT_UNITS[provider] || null;
}

export function usageDay(nowMs = Date.now()) {
  return new Date(nowMs + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

export function beijingHour(atMs) {
  return new Date(atMs + BEIJING_OFFSET_MS).getUTCHours();
}

/** 北京时间某天 00:00 的 epoch ms */
export function dayStartMs(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  if (!m) return NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - BEIJING_OFFSET_MS;
}

function nonNegNum(v) {
  if (v === null || v === undefined || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function hasNum(obj, key) {
  return obj && obj[key] !== undefined && obj[key] !== null && obj[key] !== '' && Number.isFinite(Number(obj[key]));
}

/** 从 usage 块里取上游回传的积分/credit（各家字段名兼容 credit / credits / points） */
function creditFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  for (const key of ['credit', 'credits', 'points', 'point']) {
    if (hasNum(usage, key)) {
      const n = Number(usage[key]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

/** 从 Anthropic 的 usage 块提取归一字段；没有任何 token 字段时返回 null */
export function anthropicUsageFields(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const inputKeys = ['input_tokens', 'inputTokens'];
  const outputKeys = ['output_tokens', 'outputTokens'];
  const readKeys = ['cache_read_input_tokens', 'cacheReadTokens', 'cached_tokens'];
  const writeKeys = ['cache_creation_input_tokens', 'cacheWriteTokens'];
  const any = [...inputKeys, ...outputKeys, ...readKeys, ...writeKeys].some((k) => hasNum(usage, k));
  if (!any) return null;
  const pick = (keys) => {
    for (const k of keys) if (hasNum(usage, k)) return nonNegNum(usage[k]);
    return 0;
  };
  const inputTokens = pick(inputKeys);
  const outputTokens = pick(outputKeys);
  const cacheReadTokens = pick(readKeys);
  const cacheWriteTokens = pick(writeKeys);
  const credit = creditFromUsage(usage);
  return {
    inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
    ...(credit !== null ? { credit } : {}),
  };
}

/** 从 OpenAI 的 usage 块提取归一字段；没有任何 token 字段时返回 null */
export function openaiUsageFields(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const any = ['prompt_tokens', 'completion_tokens', 'input_tokens', 'output_tokens', 'total_tokens'].some((k) => hasNum(usage, k));
  if (!any) return null;
  const prompt = hasNum(usage, 'prompt_tokens') ? nonNegNum(usage.prompt_tokens) : nonNegNum(usage.input_tokens);
  const completion = hasNum(usage, 'completion_tokens') ? nonNegNum(usage.completion_tokens) : nonNegNum(usage.output_tokens);
  const details = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const cached = details && hasNum(details, 'cached_tokens')
    ? nonNegNum(details.cached_tokens)
    : (hasNum(usage, 'prompt_cache_hit_tokens') ? nonNegNum(usage.prompt_cache_hit_tokens)
      : (hasNum(usage, 'cache_read_input_tokens') ? nonNegNum(usage.cache_read_input_tokens) : 0));
  const credit = creditFromUsage(usage);
  return {
    inputTokens: prompt, outputTokens: completion, cacheReadTokens: cached, cacheWriteTokens: 0,
    totalTokens: prompt + completion,
    ...(credit !== null ? { credit } : {}),
  };
}

function extractAnyUsage(obj) {
  if (!obj || typeof obj !== 'object') return null;
  const u = obj.usage || obj.message?.usage || obj.response?.usage;
  if (!u || typeof u !== 'object') return null;
  return anthropicUsageFields(u) || openaiUsageFields(u);
}

/**
 * 响应嗅探器：透传时旁路累计 usage（不改动任何字节）。
 * - SSE：只看 message_start / message_delta（Anthropic）以及带 usage 的事件
 * - 非流式 JSON：最多缓存 4MB 等结束后解析
 * @param {string} contentType 上游响应 content-type
 */
export function createResponseSniffer(contentType = '') {
  const isSse = /text\/event-stream/i.test(String(contentType || ''));
  if (!isSse) {
    let text = '';
    let overflow = false;
    const MAX = 4 * 1024 * 1024;
    const decoder = new TextDecoder();
    return {
      push(chunk) {
        if (overflow) return;
        text += decoder.decode(chunk, { stream: true });
        if (text.length > MAX) { overflow = true; text = ''; }
      },
      result() {
        if (overflow) return null;
        try { return extractAnyUsage(JSON.parse(text)); } catch { return null; }
      },
    };
  }

  const decoder = new TextDecoder();
  let buf = '';
  let saw = false;
  let sawError = false;
  let inputTokens = 0, outputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0;
  let credit = null;

  function apply(usage, replace) {
    if (!usage || typeof usage !== 'object') return;
    const f = anthropicUsageFields(usage);
    if (!f) return;
    saw = true;
    if (replace) {
      inputTokens = f.inputTokens; outputTokens = f.outputTokens;
      cacheReadTokens = f.cacheReadTokens; cacheWriteTokens = f.cacheWriteTokens;
    } else {
      if (hasNum(usage, 'input_tokens')) inputTokens = f.inputTokens;
      if (hasNum(usage, 'output_tokens')) outputTokens = f.outputTokens;
      if (hasNum(usage, 'cache_read_input_tokens')) cacheReadTokens = f.cacheReadTokens;
      if (hasNum(usage, 'cache_creation_input_tokens')) cacheWriteTokens = f.cacheWriteTokens;
    }
    const c = creditFromUsage(usage);
    if (c !== null) credit = c;
  }

  function handleLine(rawLine) {
    const line = rawLine.replace(/\r$/, '');
    if (!line.startsWith('data:')) return;
    const raw = line.slice(5).trim();
    if (!raw || raw === '[DONE]' || raw.length > 512 * 1024) return;
    if (!/"(usage|message_start|message_delta|error)"/.test(raw)) return;
    let obj;
    try { obj = JSON.parse(raw); } catch { return; }
    if (!obj || typeof obj !== 'object') return;
    if (obj.type === 'error') { sawError = true; return; }
    if (obj.type === 'message_start') { apply(obj.message?.usage || obj.usage, true); return; }
    if (obj.type === 'message_delta') { apply(obj.usage, false); return; }
    if (obj.usage) apply(obj.usage, false);
  }

  return {
    push(chunk) {
      buf += decoder.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
      // 单行异常大（比如超长正文 delta）且不含 usage：直接丢弃，避免内存膨胀
      if (buf.length > 2 * 1024 * 1024) buf = '';
    },
    result() {
      if (buf) { try { handleLine(buf); } catch {} buf = ''; }
      if (!saw) return null;
      return {
        inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
        totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
        ...(credit !== null ? { credit } : {}),
        ...(sawError ? { streamError: true } : {}),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// 账本存储与聚合
// ---------------------------------------------------------------------------

function emptyAcc() {
  return {
    requests: 0, ok: 0, errors: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0,
    elapsedSum: 0, elapsedCount: 0, ttftSum: 0, ttftCount: 0,
    outForTps: 0, msForTps: 0,
    creditSum: 0, creditCount: 0, creditUnit: null,
  };
}

function rowCreditValue(row) {
  for (const key of ['credit', 'credits', 'points']) {
    if (hasNum(row, key)) {
      const n = Number(row[key]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function addRowToAcc(acc, row) {
  const ok = row.ok === true;
  acc.requests += 1;
  if (ok) acc.ok += 1; else acc.errors += 1;
  const input = nonNegNum(row.inputTokens);
  const output = nonNegNum(row.outputTokens);
  const cacheRead = nonNegNum(row.cacheReadTokens);
  const cacheWrite = nonNegNum(row.cacheWriteTokens);
  acc.inputTokens += input;
  acc.outputTokens += output;
  acc.cacheReadTokens += cacheRead;
  acc.cacheWriteTokens += cacheWrite;
  acc.totalTokens += hasNum(row, 'totalTokens') ? nonNegNum(row.totalTokens) : (input + output + cacheRead + cacheWrite);
  const elapsed = hasNum(row, 'elapsedMs') ? nonNegNum(row.elapsedMs) : null;
  if (elapsed !== null) {
    acc.elapsedSum += elapsed;
    acc.elapsedCount += 1;
    if (ok && output > 0 && elapsed > 0) { acc.outForTps += output; acc.msForTps += elapsed; }
  }
  const ttft = hasNum(row, 'ttftMs') ? nonNegNum(row.ttftMs) : null;
  if (ttft !== null) { acc.ttftSum += ttft; acc.ttftCount += 1; }
  const credit = rowCreditValue(row);
  if (credit !== null) {
    acc.creditSum += credit;
    acc.creditCount += 1;
    if (!acc.creditUnit && row.creditUnit) acc.creditUnit = String(row.creditUnit);
  }
}

function roundCredit(n) {
  return Math.round(n * 1e6) / 1e6;
}

function finalizeAcc(acc, { includeCredits = false } = {}) {
  const out = {
    requests: acc.requests,
    ok: acc.ok,
    errors: acc.errors,
    successRate: acc.requests ? Math.round((acc.ok * 10000) / acc.requests) / 100 : 0,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    cacheWriteTokens: acc.cacheWriteTokens,
    totalTokens: acc.totalTokens,
    avgElapsedMs: acc.elapsedCount ? Math.round(acc.elapsedSum / acc.elapsedCount) : 0,
    avgTtftMs: acc.ttftCount ? Math.round(acc.ttftSum / acc.ttftCount) : 0,
    tokensPerSec: acc.msForTps > 0 ? Math.round((acc.outForTps * 1000 / acc.msForTps) * 10) / 10 : 0,
  };
  if (includeCredits) {
    out.credits = roundCredit(acc.creditSum);
    out.creditRequests = acc.creditCount;
    if (acc.creditUnit) out.creditUnit = acc.creditUnit;
  }
  return out;
}

function rowAtMs(row) {
  let at = row.at;
  if (typeof at === 'string') at = Date.parse(at);
  if (!Number.isFinite(at)) {
    if (typeof row.iso === 'string') at = Date.parse(row.iso);
  }
  return Number.isFinite(at) ? at : null;
}

function parseDaysParam(raw, fallback = 7) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0; // 0 = 全部
  return Math.max(1, Math.min(365, Math.floor(n)));
}

function parseTimeParam(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const n = Number(raw);
  if (Number.isFinite(n)) return n;
  const t = Date.parse(String(raw));
  return Number.isFinite(t) ? t : null;
}

function parseBoolFilter(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const s = String(raw).toLowerCase();
  if (s === '1' || s === 'true' || s === 'ok') return true;
  if (s === '0' || s === 'false' || s === 'fail' || s === 'error') return false;
  return null;
}

function emptyStatsWithName(name) {
  return { name, ...finalizeAcc(emptyAcc()) };
}

/**
 * @param {{dataDir:string, now?:()=>number, retentionDays?:number}} opts
 */
export function createUsageStore({ dataDir, now = () => Date.now(), retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  const dir = path.join(dataDir, 'usage');
  const keepDays = Number.isFinite(Number(retentionDays)) ? Math.max(0, Math.floor(Number(retentionDays))) : DEFAULT_RETENTION_DAYS;
  let lastPruneDay = '';
  const summaryCache = new Map(); // key -> { sig, value }

  function listFiles() {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    const out = [];
    for (const name of names) {
      const m = USAGE_FILE_RE.exec(name);
      if (!m) continue;
      const full = path.join(dir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      out.push({ day: m[1], file: full, size: st.size, mtimeMs: st.mtimeMs });
    }
    out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    return out;
  }

  function prune() {
    if (!(keepDays > 0)) return [];
    const cutoff = usageDay(now() - (keepDays - 1) * DAY_MS);
    const removed = [];
    for (const f of listFiles()) {
      if (f.day < cutoff) {
        try { fs.unlinkSync(f.file); removed.push(f.day); } catch {}
      }
    }
    return removed;
  }

  function record(entry = {}) {
    try {
      const at = parseTimeParam(entry.at);
      const atMs = at !== null ? at : now();
      const day = usageDay(atMs);
      const row = { ...entry, at: atMs, iso: new Date(atMs).toISOString() };
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, `usage-${day}.jsonl`), JSON.stringify(row) + '\n', 'utf8');
      const today = usageDay(now());
      if (lastPruneDay !== today) { lastPruneDay = today; prune(); }
      return row;
    } catch { return null; }
  }

  function buildRange(opts = {}) {
    const nowMs = opts.nowMs ?? now();
    const hasExplicit = opts.since !== undefined || opts.until !== undefined;
    const days = hasExplicit && opts.days === undefined ? 0 : parseDaysParam(opts.days, 7);
    let sinceMs = parseTimeParam(opts.since);
    let untilMs = parseTimeParam(opts.until);
    let fromDay, toDay;
    if (days > 0) {
      const todayDay = usageDay(nowMs);
      const firstDay = usageDay(nowMs - (days - 1) * DAY_MS);
      fromDay = sinceMs !== null ? usageDay(sinceMs) : firstDay;
      toDay = untilMs !== null ? usageDay(untilMs) : todayDay;
      if (sinceMs === null) sinceMs = dayStartMs(fromDay);
      if (untilMs === null) untilMs = dayStartMs(toDay) + DAY_MS; // exclusive
    } else if (hasExplicit) {
      fromDay = sinceMs !== null ? usageDay(sinceMs) : null;
      toDay = untilMs !== null ? usageDay(untilMs) : null;
    }
    return { nowMs, days, sinceMs, untilMs, fromDay, toDay, explicit: hasExplicit };
  }

  function fileInRange(file, range) {
    if (range.fromDay && file.day < range.fromDay) return false;
    if (range.toDay && file.day > range.toDay) return false;
    return true;
  }

  function rowInRange(row, atMs, range) {
    if (range.sinceMs !== null && atMs < range.sinceMs) return false;
    if (range.untilMs !== null && atMs >= range.untilMs) return false;
    return true;
  }

  function forEachRow(range, cb) {
    const files = listFiles().filter((f) => fileInRange(f, range));
    for (const f of files) {
      let text = '';
      try { text = fs.readFileSync(f.file, 'utf8'); } catch { continue; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const atMs = rowAtMs(row);
        if (atMs === null) continue;
        if (!rowInRange(row, atMs, range)) continue;
        row._atMs = atMs;
        cb(row);
      }
    }
  }

  function summary(opts = {}) {
    const range = buildRange(opts);
    const files = listFiles().filter((f) => fileInRange(f, range));
    const sig = files.map((f) => `${f.day}:${f.size}:${f.mtimeMs}`).join('|');
    const cacheKey = `${usageDay(range.nowMs)}|${range.days}|${range.sinceMs ?? ''}|${range.untilMs ?? ''}`;
    const hit = summaryCache.get(cacheKey);
    if (hit && hit.sig === sig) return hit.value;

    const total = emptyAcc();
    const days = new Map();
    const hours = new Map();
    const dims = { provider: new Map(), model: new Map(), account: new Map(), route: new Map() };
    const singleDay = range.fromDay && range.toDay && range.fromDay === range.toDay;

    const accFor = (map, key) => {
      let a = map.get(key);
      if (!a) { a = emptyAcc(); map.set(key, a); }
      return a;
    };

    forEachRow(range, (row) => {
      addRowToAcc(total, row);
      const day = usageDay(row._atMs);
      addRowToAcc(accFor(days, day), row);
      if (singleDay) addRowToAcc(accFor(hours, beijingHour(row._atMs)), row);
      addRowToAcc(accFor(dims.provider, String(row.provider || 'unknown')), row);
      addRowToAcc(accFor(dims.model, String(row.model || 'unknown')), row);
      addRowToAcc(accFor(dims.account, String(row.account || 'unknown')), row);
      addRowToAcc(accFor(dims.route, String(row.route || 'unknown')), row);
    });

    let dayKeys;
    if (range.days > 0) {
      dayKeys = [];
      const todayDay = usageDay(range.nowMs);
      const startDay = usageDay(range.sinceMs ?? range.nowMs);
      const endDay = range.toDay || todayDay;
      const startMs = dayStartMs(startDay);
      const count = Math.min(400, Math.max(1, Math.round((dayStartMs(endDay) - startMs) / DAY_MS) + 1));
      for (let i = 0; i < count; i++) dayKeys.push(usageDay(startMs + i * DAY_MS));
    } else {
      dayKeys = [...days.keys()].sort();
      if (!dayKeys.length && files.length) dayKeys = files.map((f) => f.day);
    }

    const byDay = dayKeys.map((day) => {
      const acc = days.get(day);
      return { day, ...finalizeAcc(acc || emptyAcc()) };
    });
    let byHour;
    if (singleDay) {
      byHour = [];
      for (let h = 0; h < 24; h++) {
        const acc = hours.get(h);
        byHour.push({ hour: h, ...finalizeAcc(acc || emptyAcc()) });
      }
    }

    const finishDim = (map, opts = {}) => [...map.entries()]
      .map(([name, acc]) => ({ name, ...finalizeAcc(acc, opts) }))
      .sort((a, b) => (b.requests - a.requests) || (b.totalTokens - a.totalTokens) || a.name.localeCompare(b.name));

    const byProvider = finishDim(dims.provider, { includeCredits: true }).map((b) => ({
      ...b,
      creditUnit: b.creditUnit || creditUnitForProvider(b.name) || null,
    }));
    // 各家积分单位不同：逐上游独立列出，绝不跨上游合计
    const creditsByProvider = byProvider.map((b) => ({
      provider: b.name,
      unit: b.creditUnit || null,
      requests: b.requests,
      creditRequests: b.creditRequests || 0,
      credits: b.credits || 0,
    }));

    const value = {
      at: new Date(range.nowMs).toISOString(),
      range: {
        days: range.days,
        since: range.sinceMs !== null ? new Date(range.sinceMs).toISOString() : null,
        until: range.untilMs !== null ? new Date(range.untilMs).toISOString() : null,
        fromDay: range.fromDay || null,
        toDay: range.toDay || null,
      },
      retentionDays: keepDays,
      totals: finalizeAcc(total),
      byDay,
      ...(byHour ? { byHour } : {}),
      byProvider,
      creditsByProvider,
      byModel: finishDim(dims.model),
      byAccount: finishDim(dims.account),
      byRoute: finishDim(dims.route),
    };
    if (summaryCache.size > 24) summaryCache.clear();
    summaryCache.set(cacheKey, { sig, value });
    return value;
  }

  function recent(opts = {}) {
    const range = buildRange(opts);
    const okFilter = parseBoolFilter(opts.ok);
    const provider = opts.provider ? String(opts.provider) : '';
    const model = opts.model ? String(opts.model) : '';
    const route = opts.route ? String(opts.route) : '';
    const account = opts.account ? String(opts.account) : '';
    const outcome = opts.outcome ? String(opts.outcome) : '';
    const q = opts.q ? String(opts.q).toLowerCase() : '';
    const limit = Math.max(1, Math.min(500, Math.floor(Number(opts.limit) || 100)));
    const offset = Math.max(0, Math.floor(Number(opts.offset) || 0));
    const files = listFiles().filter((f) => fileInRange(f, range));
    const items = [];
    let total = 0;
    for (let fi = files.length - 1; fi >= 0; fi--) {
      let text = '';
      try { text = fs.readFileSync(files[fi].file, 'utf8'); } catch { continue; }
      const lines = text.split('\n');
      for (let li = lines.length - 1; li >= 0; li--) {
        const line = lines[li];
        if (!line.trim()) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
        const atMs = rowAtMs(row);
        if (atMs === null) continue;
        if (!rowInRange(row, atMs, range)) continue;
        if (okFilter !== null && (row.ok === true) !== okFilter) continue;
        if (provider && String(row.provider || '') !== provider) continue;
        if (model && String(row.model || '') !== model) continue;
        if (route && String(row.route || '') !== route) continue;
        if (account && String(row.account || '') !== account) continue;
        if (outcome && String(row.outcome || '') !== outcome) continue;
        if (q) {
          const hay = [row.provider, row.model, row.requestedModel, row.route, row.account, row.errorKind, row.error]
            .filter(Boolean).join(' ').toLowerCase();
          if (!hay.includes(q)) continue;
        }
        total += 1;
        if (items.length < limit && total > offset) items.push(row);
      }
    }
    return { at: new Date(range.nowMs).toISOString(), total, limit, offset, items };
  }

  return { dir, record, summary, recent, prune, listFiles };
}

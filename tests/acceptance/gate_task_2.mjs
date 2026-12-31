// Gate-Cmd: node --test tests/acceptance/gate_task_2.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { USAGE_FILE_RE, usageDay, createUsageLog } from '../../doubao-proxy/usage.mjs';

const SCHEMA_KEYS = ['at', 'channel', 'ok', 'status', 'model', 'account', 'durationMs', 'ttftMs', 'inputTokens', 'outputTokens', 'reuse', 'stream'].sort();
const SUMMARY_KEYS = ['days', 'sinceDay', 'total', 'ok', 'errors', 'inputTokens', 'outputTokens', 'avgDurationMs', 'avgTtftMs', 'byDay', 'byChannel', 'byModel', 'byAccount'];

function mkTmp(t, prefix = 'doubao-gate-task2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
  });
  return dir;
}

function addDays(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

function entry(overrides = {}) {
  return {
    at: new Date(Date.parse('2026-12-30T16:30:00.000Z')).toISOString(),
    channel: 'chat',
    ok: true,
    status: 200,
    model: 'm1',
    account: 'slot-1',
    durationMs: 1234,
    ttftMs: 234,
    inputTokens: 100,
    outputTokens: 50,
    reuse: false,
    stream: true,
    ...overrides,
  };
}

test('USAGE_FILE_RE matches Beijing usage filenames and usageDay uses UTC+8', () => {
  assert.equal(USAGE_FILE_RE.test('doubao-usage-2026-12-30.jsonl'), true);
  assert.equal(USAGE_FILE_RE.test('doubao-usage-2026-1-1.jsonl'), false);
  assert.equal(USAGE_FILE_RE.test('doubao-usage-2026-12-30.json'), false);
  assert.equal(USAGE_FILE_RE.test('other-2026-12-30.jsonl'), false);

  assert.equal(usageDay(Date.parse('2026-12-30T15:59:59.999Z')), '2026-12-30');
  assert.equal(usageDay(Date.parse('2026-12-30T16:00:00.000Z')), '2026-12-31');
  assert.equal(usageDay(Date.parse('2026-12-30T16:30:00.000Z')), '2026-12-31');
});

test('record writes one fixed-schema JSONL line under usage/ for the Beijing day', (t) => {
  const dir = mkTmp(t);
  const nowMs = Date.parse('2026-12-30T16:30:00.000Z');
  const log = createUsageLog({ dataDir: dir, now: () => nowMs });
  assert.equal(path.resolve(log.dir), path.resolve(dir, 'usage'));

  const e = entry();
  log.record(e);

  const file = path.join(dir, 'usage', 'doubao-usage-2026-12-31.jsonl');
  assert.equal(fs.existsSync(file), true);
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.trim() !== '');
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(rec).sort(), SCHEMA_KEYS);
  for (const k of SCHEMA_KEYS) assert.deepEqual(rec[k], e[k], `field ${k}`);
});

test('record swallows write failures and malformed entries without throwing', (t) => {
  const dir = mkTmp(t);
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory', 'utf8');
  const badLog = createUsageLog({ dataDir: blocker, now: () => Date.parse('2026-12-30T16:30:00.000Z') });
  assert.doesNotThrow(() => badLog.record(entry()));

  const goodLog = createUsageLog({ dataDir: path.join(dir, 'ok'), now: () => Date.parse('2026-12-30T16:30:00.000Z') });
  assert.doesNotThrow(() => goodLog.record(undefined));
});

test('summary aggregates within day range, averages, fields and dimension keys', (t) => {
  const dir = mkTmp(t);
  const baseMs = Date.parse('2026-12-30T16:30:00.000Z');
  const day = usageDay(baseMs);
  let nowMs = baseMs;
  const log = createUsageLog({ dataDir: dir, now: () => nowMs });

  log.record(entry({
    at: new Date(baseMs).toISOString(),
    channel: 'chat', ok: true, status: 200, model: 'm1', account: 'slot-1',
    durationMs: 100, ttftMs: 10, inputTokens: 10, outputTokens: 5, reuse: false, stream: true,
  }));

  const day2Ms = baseMs - 2 * 86400000;
  nowMs = day2Ms;
  log.record(entry({
    at: new Date(day2Ms).toISOString(),
    channel: 'acp', ok: false, status: 502, model: 'm2', account: 'slot-2',
    durationMs: 300, ttftMs: 30, inputTokens: 20, outputTokens: 7, reuse: true, stream: false,
  }));

  const oldMs = baseMs - 10 * 86400000;
  nowMs = oldMs;
  log.record(entry({
    at: new Date(oldMs).toISOString(),
    channel: 'chat', ok: true, status: 200, model: 'old', account: 'slot-9',
    durationMs: 999, ttftMs: 999, inputTokens: 999, outputTokens: 999,
  }));

  nowMs = baseMs;
  const s = log.summary({ days: 7 });
  for (const k of SUMMARY_KEYS) assert.ok(Object.prototype.hasOwnProperty.call(s, k), `summary field ${k}`);
  assert.equal(s.days, 7);
  assert.match(s.sinceDay, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(s.total, 2);
  assert.equal(s.ok, 1);
  assert.equal(s.errors, 1);
  assert.equal(s.inputTokens, 30);
  assert.equal(s.outputTokens, 12);
  assert.equal(s.avgDurationMs, 200);
  assert.equal(s.avgTtftMs, 20);
  for (const dim of ['byDay', 'byChannel', 'byModel', 'byAccount']) {
    assert.equal(typeof s[dim], 'object');
    assert.notEqual(s[dim], null);
  }
  const byChannelJson = JSON.stringify(s.byChannel);
  for (const k of ['chat', 'acp']) assert.ok(byChannelJson.includes(k), `byChannel ${k}`);
  const byModelJson = JSON.stringify(s.byModel);
  for (const k of ['m1', 'm2']) assert.ok(byModelJson.includes(k), `byModel ${k}`);
  const byAccountJson = JSON.stringify(s.byAccount);
  for (const k of ['slot-1', 'slot-2']) assert.ok(byAccountJson.includes(k), `byAccount ${k}`);
  assert.ok(JSON.stringify(s.byDay).includes(day), `byDay ${day}`);
  assert.equal(byModelJson.includes('old'), false);
});

test('summary clamps days into 1..90 and defaults to 7', (t) => {
  const dir = mkTmp(t);
  const log = createUsageLog({ dataDir: dir, now: () => Date.parse('2026-12-30T16:30:00.000Z') });
  assert.equal(log.summary().days, 7);
  assert.equal(log.summary({ days: 0 }).days, 1);
  assert.equal(log.summary({ days: -5 }).days, 1);
  assert.equal(log.summary({ days: 999 }).days, 90);
});

test('summary ignores malformed JSONL lines and blank lines', (t) => {
  const dir = mkTmp(t);
  const nowMs = Date.parse('2026-12-30T16:30:00.000Z');
  const log = createUsageLog({ dataDir: dir, now: () => nowMs });
  log.record(entry());
  const file = path.join(dir, 'usage', 'doubao-usage-2026-12-31.jsonl');
  fs.appendFileSync(file, 'not-json-at-all\n\n{"broken":\n', 'utf8');
  const s = log.summary({ days: 7 });
  assert.equal(s.total, 1);
  assert.equal(s.ok, 1);
});

test('record prunes old usage files by retentionDays, keeps recent/other files, at most once per Beijing day', (t) => {
  const dir = mkTmp(t);
  const nowMs = Date.parse('2026-12-30T16:30:00.000Z');
  const day = usageDay(nowMs);
  const usageDir = path.join(dir, 'usage');
  fs.mkdirSync(usageDir, { recursive: true });
  const oldDay = addDays(day, -10);
  const recentDay = addDays(day, -2);
  const oldFile = path.join(usageDir, `doubao-usage-${oldDay}.jsonl`);
  const recentFile = path.join(usageDir, `doubao-usage-${recentDay}.jsonl`);
  const otherFile = path.join(usageDir, 'notes.txt');
  fs.writeFileSync(oldFile, '', 'utf8');
  fs.writeFileSync(recentFile, '', 'utf8');
  fs.writeFileSync(otherFile, 'keep', 'utf8');

  const log = createUsageLog({ dataDir: dir, now: () => nowMs, retentionDays: 5 });
  log.record(entry());
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(recentFile), true);
  assert.equal(fs.existsSync(otherFile), true);

  // 同一北京日已清理过一次：再放回旧文件，第二次 record 不应再执行清理
  fs.writeFileSync(oldFile, '', 'utf8');
  log.record(entry());
  assert.equal(fs.existsSync(oldFile), true);
});

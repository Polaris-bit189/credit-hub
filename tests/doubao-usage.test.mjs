import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createUsageLog, usageDay, USAGE_FILE_RE } from '../doubao-proxy/usage.mjs';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'doubao-usage-test-'));
}

test('usage: 北京时间日期与文件名正则', () => {
  assert.equal(usageDay(Date.UTC(2026, 11, 30, 15, 59, 0)), '2026-12-30');
  assert.equal(usageDay(Date.UTC(2026, 11, 30, 16, 0, 0)), '2026-12-31');
  assert.equal(USAGE_FILE_RE.test('doubao-usage-2026-12-31.jsonl'), true);
  assert.equal(USAGE_FILE_RE.test('other.jsonl'), false);
});

test('usage: record 落盘并 summary 汇总', () => {
  const dir = tmpDir();
  try {
    const t = Date.UTC(2026, 11, 30, 17, 0, 0); // 北京时间 2026-12-31 01:00
    const log = createUsageLog({ dataDir: dir, now: () => t });
    log.record({ channel: 'chat', ok: true, status: 200, model: 'm1', account: 'slot-1', durationMs: 1000, ttftMs: 200, inputTokens: 100, outputTokens: 50, reuse: false, stream: true });
    log.record({ channel: 'acp', ok: false, status: 502, model: 'm1', account: 'slot-2', durationMs: 3000, ttftMs: null, inputTokens: 10, outputTokens: 0, reuse: false, stream: false });
    const file = path.join(dir, 'usage', 'doubao-usage-2026-12-31.jsonl');
    assert.equal(fs.existsSync(file), true);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    const rec = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(rec), ['at', 'channel', 'ok', 'status', 'model', 'account', 'durationMs', 'ttftMs', 'inputTokens', 'outputTokens', 'reuse', 'stream']);

    const s = log.summary({ days: 1 });
    assert.equal(s.days, 1);
    assert.equal(s.sinceDay, '2026-12-31');
    assert.equal(s.total, 2);
    assert.equal(s.ok, 1);
    assert.equal(s.errors, 1);
    assert.equal(s.inputTokens, 110);
    assert.equal(s.outputTokens, 50);
    assert.equal(s.avgDurationMs, 2000);
    assert.equal(s.avgTtftMs, 200);
    assert.equal(s.byDay['2026-12-31'].requests, 2);
    assert.equal(s.byChannel.chat.requests, 1);
    assert.equal(s.byChannel.acp.errors, 1);
    assert.equal(s.byModel.m1.requests, 2);
    assert.equal(s.byModel.m1.avgDurationMs, 2000);
    assert.equal(s.byAccount['slot-1'].ok, 1);
    assert.equal(s.byAccount['slot-2'].errors, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage: 坏行忽略；超出保留期的旧文件被清理；days 窗口过滤旧日', () => {
  const dir = tmpDir();
  try {
    const usageDir = path.join(dir, 'usage');
    fs.mkdirSync(usageDir, { recursive: true });
    fs.writeFileSync(path.join(usageDir, 'doubao-usage-2020-01-01.jsonl'), '{"ok":true}\n');
    const t = Date.UTC(2026, 11, 30, 17, 0, 0);
    const log = createUsageLog({ dataDir: dir, now: () => t, retentionDays: 30 });
    log.record({ channel: 'chat', ok: true, status: 200, model: 'm1', account: 'slot-1', durationMs: 10, ttftMs: 5, inputTokens: 1, outputTokens: 1, reuse: true, stream: true });
    assert.equal(fs.existsSync(path.join(usageDir, 'doubao-usage-2020-01-01.jsonl')), false);
    fs.appendFileSync(path.join(usageDir, 'doubao-usage-2026-12-31.jsonl'), 'not-json\n');
    const s = log.summary({ days: 1 });
    assert.equal(s.total, 1);
    assert.equal(s.errors, 0);
    const empty = log.summary({ days: 1 });
    assert.equal(empty.total, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('usage: 危险维度 key（__proto__/constructor/toString）各自成桶且不污染原型', () => {
  const dir = tmpDir();
  try {
    const t = Date.UTC(2026, 11, 30, 17, 0, 0);
    const log = createUsageLog({ dataDir: dir, now: () => t });
    log.record({ channel: '__proto__', ok: true, status: 200, model: '__proto__', account: 'constructor', inputTokens: 1, outputTokens: 1 });
    log.record({ channel: 'constructor', ok: true, status: 200, model: 'constructor', account: 'toString', inputTokens: 2, outputTokens: 2 });
    log.record({ channel: 'toString', ok: false, status: 500, model: 'toString', account: '__proto__', inputTokens: 3, outputTokens: 0 });
    const s = log.summary({ days: 1 });
    assert.equal(Object.getPrototypeOf(s.byModel), null);
    assert.equal(Object.getPrototypeOf(s.byAccount), null);
    assert.equal(Object.getPrototypeOf(s.byChannel), null);
    assert.equal(s.byModel['__proto__'].requests, 1);
    assert.equal(s.byModel['constructor'].requests, 1);
    assert.equal(s.byModel['toString'].requests, 1);
    assert.equal(s.byModel['toString'].errors, 1);
    assert.equal(s.byModel['toString'].inputTokens, 3);
    assert.equal(s.byAccount['constructor'].ok, 1);
    assert.equal(s.byAccount['toString'].ok, 1);
    assert.equal(s.byAccount['__proto__'].errors, 1);
    assert.equal(s.byChannel['__proto__'].requests, 1);
    assert.equal(s.byChannel['constructor'].ok, 1);
    assert.equal(s.byChannel['toString'].errors, 1);

    assert.equal(({}).requests, undefined);
    assert.equal(Object.prototype.requests, undefined);
    const json = JSON.stringify(s);
    const parsed = JSON.parse(json);
    assert.equal(parsed.byModel['__proto__'].requests, 1);
    assert.equal(parsed.byModel['constructor'].ok, 1);
    assert.equal(parsed.byModel['toString'].errors, 1);
    assert.equal(parsed.byAccount['__proto__'].errors, 1);
    assert.equal(parsed.byChannel['__proto__'].ok, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

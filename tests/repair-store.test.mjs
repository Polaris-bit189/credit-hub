import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRepairStore, failureFingerprint, configHash, bjDay, writeJsonAtomic } from '../lib/repair-store.mjs';

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-repair-store-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ defaultRoute: 'pool-main', routes: { 'pool-main': { chain: [] } } }), 'utf8');
  return { dir, configPath, stateDir: path.join(dir, 'state') };
}

const CHECKS = [
  { id: 'probe.workbuddy', status: 'warn', severity: 'minor', code: 'probe_rate_limited', provider: 'workbuddy' },
  { id: 'probe.loomy', status: 'fail', severity: 'major', code: 'probe_unreachable', provider: 'loomy' },
  { id: 'accounts.checkin', status: 'ok', severity: 'info' },
];

test('failureFingerprint：同一组 major/blocker 失败得到同一指纹；顺序无关；minor 不参与', () => {
  const a = failureFingerprint(CHECKS, 'cfg1');
  const b = failureFingerprint([...CHECKS].reverse(), 'cfg1');
  assert.equal(a, b);
  assert.equal(a.length, 32);
  // 加一条 minor warn（不参与）→ 指纹不变
  const c = failureFingerprint([...CHECKS, { id: 'x', status: 'warn', severity: 'minor', code: 'c' }], 'cfg1');
  assert.equal(a, c);
  // config 变了 → 指纹变
  assert.notEqual(a, failureFingerprint(CHECKS, 'cfg2'));
  // 失败项变了 → 指纹变
  assert.notEqual(a, failureFingerprint([{ id: 'probe.x', status: 'fail', severity: 'major' }], 'cfg1'));
});

test('configHash：文件内容变化则哈希变', () => {
  const { configPath } = tmp();
  const h1 = configHash(configPath);
  fs.appendFileSync(configPath, ' ');
  const h2 = configHash(configPath);
  assert.notEqual(h1, h2);
  assert.equal(h2.length, 64);
});

test('配额：每日 2 次上限；定时最多 1 次', () => {
  let t = Date.UTC(2026, 11, 30, 1, 0); // 北京 09:00
  const { stateDir, configPath } = tmp();
  const s = createRepairStore({ stateDir, configPath, now: () => t });
  assert.equal(s.canDiagnose({ scheduled: true }).ok, true);
  s.recordDiagnosis({ scheduled: true, ok: true });
  assert.equal(s.canDiagnose({ scheduled: true }).ok, false); // 定时额度用完
  assert.equal(s.canDiagnose({ scheduled: false }).ok, true); // 手动还有 1 次
  s.recordDiagnosis({ ok: true });
  assert.equal(s.canDiagnose({ scheduled: false }).ok, false); // 今日用尽
  // 次日恢复
  t += 86400 * 1000;
  assert.equal(s.canDiagnose({ scheduled: true }).ok, true);
});

test('指纹冷却：同指纹 6 小时内不重复诊断；48 小时内最多 2 次；2 次后 needs_human', () => {
  let t = Date.UTC(2026, 11, 30, 1, 0);
  const { stateDir, configPath } = tmp();
  const s = createRepairStore({ stateDir, configPath, now: () => t });
  const fp = 'fp-abc';
  s.recordDiagnosis({ fingerprint: fp, ok: true });
  assert.equal(s.canDiagnose({ fingerprint: fp }).ok, false, '6 小时内不重复');
  t += 6 * 3600 * 1000 + 1000;
  assert.equal(s.canDiagnose({ fingerprint: fp }).ok, true);
  // 当日已达 2 次，跨天再试
  t = Date.UTC(2026, 12, 1, 1, 0);
  s.recordDiagnosis({ fingerprint: fp, ok: true });
  assert.equal(s.canDiagnose({ fingerprint: fp }).ok, false, '第 2 次后 needs_human');
  assert.match(s.canDiagnose({ fingerprint: fp }).reason, /needs_human/);
  // 48 小时窗口过后同指纹重新允许
  t += 49 * 3600 * 1000;
  assert.equal(s.canDiagnose({ fingerprint: fp }).ok, true);
});

test('熔断：连续 2 次失败停 6 小时；429 退避 1 小时；成功即重置', () => {
  let t = Date.UTC(2026, 11, 30, 1, 0);
  const { stateDir, configPath } = tmp();
  // 配额放大，避免「每日 2 次」干扰熔断断言
  const s = createRepairStore({ stateDir, configPath, now: () => t, quota: { maxDiagnosesPerDay: 20 } });
  s.recordDiagnosis({ ok: false, errorKind: 'network' });
  assert.equal(s.canDiagnose().ok, true, '1 次失败还不熔断');
  s.recordDiagnosis({ ok: false, errorKind: 'network' });
  assert.equal(s.canDiagnose().ok, false, '2 次失败 → 熔断');
  assert.match(s.canDiagnose().reason, /熔断/);
  t += 6 * 3600 * 1000 + 1000;
  assert.equal(s.canDiagnose().ok, true, '6 小时后恢复');
  s.recordDiagnosis({ ok: false, errorKind: 'rate_limited' });
  assert.equal(s.canDiagnose().ok, false, '429 退避 1 小时');
  t += 3600 * 1000 + 1000;
  assert.equal(s.canDiagnose().ok, true, '1 小时后恢复');
  s.recordDiagnosis({ ok: true });
  // 成功会把连续失败清零
  s.recordDiagnosis({ ok: false, errorKind: 'network' });
  s.recordDiagnosis({ ok: true });
  s.recordDiagnosis({ ok: false, errorKind: 'network' });
  assert.equal(s.canDiagnose().ok, true, '中间成功重置了连续失败计数');
});

test('提议：addProposal 带 baseConfigHash；幂等查找；pending/applied 筛选', () => {
  const t = Date.UTC(2026, 11, 30, 1, 0);
  const { stateDir, configPath } = tmp();
  const s = createRepairStore({ stateDir, configPath, now: () => t });
  const p = s.addProposal({ action: { type: 'set_provider_model', provider: 'ginka_free', model: 'm9' }, rationale: 'r', diagnosis: 'd', confidence: 0.8 });
  assert.equal(p.status, 'pending');
  assert.equal(p.baseConfigHash, configHash(configPath));
  assert.equal(s.pendingProposals().length, 1);
  assert.equal(s.findProposal(p.id).proposal.id, p.id);
  s.updateProposal(p.id, { status: 'applied', appliedAt: new Date(t).toISOString() });
  assert.equal(s.pendingProposals().length, 0);
  assert.equal(s.appliedProposals().length, 1);
});

test('提议：过期惰性标记 expired', () => {
  let t = Date.UTC(2026, 11, 30, 1, 0);
  const { stateDir, configPath } = tmp();
  const s = createRepairStore({ stateDir, configPath, now: () => t });
  const p = s.addProposal({ action: { type: 'set_provider_model', provider: 'x', model: 'y' } });
  t += 24 * 3600 * 1000 + 1000;
  const pending = s.pendingProposals();
  assert.equal(pending.length, 0);
  assert.equal(s.findProposal(p.id).proposal.status, 'expired');
});

test('backupConfig：写入 config-backups/config-<id>.json 且内容一致', () => {
  const { stateDir, configPath } = tmp();
  const s = createRepairStore({ stateDir, configPath });
  const dest = s.backupConfig('rp-x');
  assert.ok(dest && fs.existsSync(dest));
  assert.equal(fs.readFileSync(dest, 'utf8'), fs.readFileSync(configPath, 'utf8'));
  assert.match(dest, /config-backups[\\/]config-rp-x\.json$/);
});

test('canApproveConfig / recordConfigApproval：每日 3 次上限', () => {
  const { stateDir, configPath } = tmp();
  const s = createRepairStore({ stateDir, configPath });
  assert.equal(s.canApproveConfig(), true);
  s.recordConfigApproval();
  s.recordConfigApproval();
  s.recordConfigApproval();
  assert.equal(s.canApproveConfig(), false);
});

test('writeJsonAtomic / bjDay 基线', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-wj-'));
  try {
    const f = path.join(dir, 'a.json');
    writeJsonAtomic(f, { a: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { a: 1 });
    assert.equal(bjDay(Date.UTC(2026, 11, 29, 16, 30)), '2026-12-30');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

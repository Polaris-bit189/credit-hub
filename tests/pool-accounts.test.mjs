import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHealth } from '../lib/health.mjs';
import { hashCode } from '../lib/stickiness.mjs';

test('health: 账号级冷却独立于 provider 级冷却', () => {
  let now = 1_000_000;
  const h = createHealth({ now: () => now });
  h.markFail('p', { seconds: 15, kind: 'server', account: 'slot-2' });
  assert.equal(h.accountCooldownUntil('p', 'slot-2'), now + 15_000);
  assert.equal(h.accountCooldownUntil('p', 'slot-3'), null);
  assert.equal(h.cooldownUntil('p'), null);
  now += 15_000;
  assert.equal(h.accountCooldownUntil('p', 'slot-2'), null);
  h.markFail('p', { seconds: 15, kind: 'server', account: 'slot-2' });
  h.markOk('p', 10, 'slot-2');
  assert.equal(h.accountCooldownUntil('p', 'slot-2'), null);
});

test('health: 账号级失败指数退避 15→30→60→…（封顶 300s），markOk 清零', () => {
  const h = createHealth({ now: () => 1_000_000 });
  assert.equal(h.markFail('p', { seconds: 15, kind: 'server', account: 'a' }).cooldownSeconds, 15);
  assert.equal(h.markFail('p', { seconds: 15, kind: 'rate', account: 'a' }).cooldownSeconds, 30);
  assert.equal(h.markFail('p', { seconds: 15, kind: 'rate', account: 'a' }).cooldownSeconds, 60);
  assert.equal(h.markFail('p', { seconds: 15, kind: 'rate', account: 'a' }).cooldownSeconds, 120);
  assert.equal(h.markFail('p', { seconds: 15, kind: 'rate', account: 'a' }).cooldownSeconds, 240);
  assert.equal(h.markFail('p', { seconds: 15, kind: 'rate', account: 'a' }).cooldownSeconds, 300);
  assert.equal(h.markFail('p', { seconds: 15, kind: 'rate', account: 'a' }).cooldownSeconds, 300);
  h.markOk('p', 5, 'a');
  assert.equal(h.markFail('p', { seconds: 15, kind: 'server', account: 'a' }).cooldownSeconds, 15);
});

test('health: provider 级失败仍按传入 seconds；reset 清账号级；snapshot 含 accountCooldowns', () => {
  const now = 2_000_000;
  const h = createHealth({ now: () => now });
  h.markFail('p', { seconds: 30, kind: 'rate' });
  assert.equal(h.cooldownUntil('p'), now + 30_000);
  h.markFail('p', { seconds: 15, kind: 'server', account: 'a' });
  const snap = h.snapshot().p;
  assert.equal(snap.accountCooldowns.a, now + 15_000);
  h.reset();
  assert.deepEqual(h.snapshot(), {});
  assert.equal(h.accountCooldownUntil('p', 'a'), null);
});

test('health: markAccountFail 只罚账号、指数退避、不影响 provider 健康计数', () => {
  const h = createHealth({ now: () => 1_000_000 });
  const r1 = h.markAccountFail('p', 'slot-2', { seconds: 15 });
  assert.equal(r1.cooldownSeconds, 15);
  assert.ok(h.accountCooldownUntil('p', 'slot-2') > 1_000_000);
  const r2 = h.markAccountFail('p', 'slot-2', { seconds: 15 });
  assert.equal(r2.cooldownSeconds, 30);
  assert.equal(h.snapshot().p.fail, 0); // provider 未计数
  assert.equal(h.cooldownUntil('p'), null);
});

test('stickiness: hashCode 稳定且确定性', () => {
  assert.equal(hashCode('abc'), hashCode('abc'));
  assert.notEqual(hashCode('abc'), hashCode('abd'));
  assert.match(hashCode('hello'), /^[a-z0-9]+$/);
});

test('stickiness: conversationKey 头 > metadata > 首条 user；get/set/过期', async () => {
  const { conversationKey, createStickiness } = await import('../lib/stickiness.mjs');
  assert.equal(conversationKey({ headers: { 'x-session-id': ' s1 ' } }, {}), 'h:s1');
  assert.equal(conversationKey({ headers: {} }, { metadata: { user_id: 'u1' }, messages: [] }), 'u:u1');
  const t = conversationKey({}, { messages: [{ role: 'user', content: '你好' }] });
  assert.match(t, /^t:[a-z0-9]+$/);
  assert.equal(conversationKey({}, {}), '');

  let now = 1_000;
  const st = createStickiness({ ttlMs: 5000, now: () => now });
  assert.equal(st.get('k'), null);
  st.set('k', 'doubao', 'slot-2');
  assert.deepEqual(st.get('k'), { provider: 'doubao', account: 'slot-2' });
  now += 5001;
  assert.equal(st.get('k'), null);
  st.set('k', 'doubao', '');
  assert.deepEqual(st.get('k'), { provider: 'doubao', account: '' });
  st.clear();
  assert.equal(st.get('k'), null);
});

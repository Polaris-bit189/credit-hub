import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createResponseStore, ResponseStoreError, responseOwner, RESPONSE_STORE_DEFAULTS } from '../doubao-proxy/responses-store.mjs';

test('responses-store: 默认上限常量与 put/get/delete 往返', () => {
  assert.equal(RESPONSE_STORE_DEFAULTS.ttlMs, 3600 * 1000);
  assert.equal(RESPONSE_STORE_DEFAULTS.maxEntries, 128);
  assert.equal(RESPONSE_STORE_DEFAULTS.maxBytes, 64 * 1024 * 1024);
  const store = createResponseStore();
  assert.equal(responseOwner('k1').length, 64);
  assert.notEqual(responseOwner('k1'), responseOwner('k2'));
  const response = { id: 'resp_1', object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hi' }] }] };
  assert.equal(store.put('ownerA', response, { history: [{ role: 'user', content: 'hi' }], inputItems: [{ role: 'user', content: 'hi' }] }), true);
  const rec = store.get('ownerA', 'resp_1');
  assert.deepEqual(rec.response, response);
  assert.equal(rec.history.length, 1);
  assert.equal(rec.inputItems.length, 1);
  assert.equal(store.stats().entries, 1);
  assert.ok(store.stats().bytes > 0);
  store.delete('ownerA', 'resp_1');
  assert.throws(() => store.get('ownerA', 'resp_1'), (e) => e instanceof ResponseStoreError && e.code === 'response_not_found' && e.status === 404);
});

test('responses-store: owner 隔离、太大不缓存、LRU 条数/字节淘汰', () => {
  const store = createResponseStore({ maxEntries: 2, maxBytes: 1000 });
  const mk = (id, text) => ({ id, object: 'response', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] });
  assert.equal(store.put('o1', mk('a', 'A')), true);
  assert.equal(store.put('o1', mk('b', 'B')), true);
  assert.throws(() => store.get('o2', 'a'), (e) => e.code === 'response_not_found');
  store.get('o1', 'a'); // touch a → b 最旧
  assert.equal(store.put('o1', mk('c', 'C')), true);
  assert.throws(() => store.get('o1', 'b'), (e) => e.code === 'response_not_found');
  assert.equal(store.get('o1', 'a').response.id, 'a');
  assert.equal(store.get('o1', 'c').response.id, 'c');
  // 超过 maxBytes 的单条拒绝
  assert.equal(store.put('o1', mk('huge', 'x'.repeat(2000))), false);
  // 字节上限挤出旧条目（单条 248 B：2 条 496≤500 保留，3 条 744>500 挤出最旧）
  const small = createResponseStore({ maxEntries: 10, maxBytes: 500 });
  assert.equal(small.put('o', mk('x', 'x'.repeat(100))), true);
  assert.equal(small.put('o', mk('y', 'y'.repeat(100))), true);
  assert.equal(small.put('o', mk('z', 'z'.repeat(100))), true);
  assert.equal(small.stats().entries, 2);
});

test('responses-store: TTL 过期（注入 now）', () => {
  let t = 100000;
  const store = createResponseStore({ now: () => t, ttlMs: 1000 });
  store.put('o', { id: 'r1', object: 'response', output: [] });
  assert.equal(store.get('o', 'r1').response.id, 'r1');
  t += 1001;
  assert.throws(() => store.get('o', 'r1'), (e) => e.code === 'response_not_found');
});

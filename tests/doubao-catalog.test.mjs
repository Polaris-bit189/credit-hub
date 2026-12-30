import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCatalog, modelListPayload } from '../doubao-proxy/catalog.mjs';

test('catalog: 多槽合并去重、并集 efforts/agentModes、默认标记按槽记录', () => {
  const snap = mergeCatalog([
    { slot: 1, models: [
      { id: 'b', name: 'B', isDefault: true, efforts: ['low', 'medium'], defaultEffort: 'medium', available: true, agentMode: 1 },
      { id: 'a', name: 'A', isDefault: false, efforts: ['high'], defaultEffort: 'high', available: true, agentMode: 2 },
    ] },
    { slot: 2, models: [
      { id: 'b', name: 'B2', isDefault: true, efforts: ['high'], defaultEffort: 'high', available: false, agentMode: 2 },
      { id: 'c', name: 'C', isDefault: false, efforts: [], defaultEffort: '', available: true, agentMode: '' },
    ] },
    { slot: 3, models: null },
  ]);
  assert.equal(snap.count, 3);
  assert.deepEqual(snap.models.map((m) => m.id), ['a', 'b', 'c']);
  const b = snap.models.find((m) => m.id === 'b');
  assert.deepEqual(b.slots, [1, 2]);
  assert.deepEqual(b.default_for_slots, [1, 2]);
  assert.deepEqual(b.efforts, ['low', 'medium', 'high']);
  assert.equal(b.defaultEffort, 'medium');
  assert.deepEqual(b.agentModes, ['1', '2']);
  assert.equal(b.available, false);
  const a = snap.models.find((m) => m.id === 'a');
  assert.equal(a.name, 'A');
  assert.deepEqual(a.slots, [1]);
});

test('catalog: 忽略非法条目；modelListPayload 映射且空时回落 auto', () => {
  const snap = mergeCatalog([{ slot: 1, models: [{ id: '', name: 'bad' }, null, { id: 'm', name: 'M' }] }]);
  assert.equal(snap.count, 1);
  const payload = modelListPayload(snap);
  assert.equal(payload.object, 'list');
  assert.equal(payload.has_more, false);
  assert.deepEqual(payload.data[0], { id: 'm', object: 'model', display_name: 'M', created: 0, owned_by: 'doubao' });
  const empty = modelListPayload({ models: [] });
  assert.equal(empty.data.length, 1);
  assert.equal(empty.data[0].id, 'auto');
});

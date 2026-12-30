// Gate-Cmd: node --test tests/acceptance/gate_task_5.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCatalog, modelListPayload } from '../../doubao-proxy/catalog.mjs';

function model(overrides = {}) {
  return {
    id: 'm1',
    name: 'Model One',
    isDefault: false,
    efforts: ['low', 'high'],
    defaultEffort: 'low',
    available: true,
    agentMode: 1,
    ...overrides,
  };
}

test('mergeCatalog sorts by id and emits frozen merged model shape', () => {
  const snapshot = mergeCatalog([
    { slot: 2, models: [model({ id: 'zeta', name: 'Zeta', isDefault: true, efforts: ['low', 'high'], defaultEffort: 'low', agentMode: 1 })] },
    { slot: 1, models: [model({ id: 'alpha', name: 'Alpha', isDefault: true, efforts: ['low', 'medium'], defaultEffort: 'medium', agentMode: 2 })] },
    { slot: 3, models: [model({ id: 'beta', name: 'Beta', isDefault: false, efforts: [], defaultEffort: '', available: false, agentMode: 1 })] },
  ]);
  assert.equal(snapshot.count, 3);
  assert.deepEqual(snapshot.models.map((m) => m.id), ['alpha', 'beta', 'zeta']);

  const alpha = snapshot.models.find((m) => m.id === 'alpha');
  assert.equal(alpha.name, 'Alpha');
  assert.deepEqual(alpha.default_for_slots, [1]);
  assert.equal(alpha.available, true);
  assert.deepEqual(alpha.efforts, ['low', 'medium']);
  assert.equal(alpha.defaultEffort, 'medium');
  assert.deepEqual(alpha.agentModes, ['2']);
  assert.deepEqual(alpha.slots, [1]);

  const beta = snapshot.models.find((m) => m.id === 'beta');
  assert.equal(beta.name, 'Beta');
  assert.deepEqual(beta.default_for_slots, []);
  assert.equal(beta.available, false);
  assert.deepEqual(beta.efforts, []);
  assert.equal(beta.defaultEffort, '');
  assert.deepEqual(beta.slots, [3]);
});

test('mergeCatalog merges same model id across slots into slots/default_for_slots lists', () => {
  const snapshot = mergeCatalog([
    { slot: 1, models: [model({ id: 'shared', name: 'Shared', isDefault: true, efforts: ['low'], defaultEffort: 'low', available: true, agentMode: 1 })] },
    { slot: 2, models: [model({ id: 'shared', name: 'Shared', isDefault: false, efforts: ['low'], defaultEffort: 'low', available: true, agentMode: 1 })] },
  ]);
  assert.equal(snapshot.count, 1);
  assert.equal(snapshot.models.length, 1);
  const m = snapshot.models[0];
  assert.equal(m.id, 'shared');
  assert.equal(m.name, 'Shared');
  assert.deepEqual(m.slots, [1, 2]);
  assert.deepEqual(m.default_for_slots, [1]);
  assert.equal(m.available, true);
  assert.deepEqual(m.efforts, ['low']);
  assert.equal(m.defaultEffort, 'low');
  assert.deepEqual(m.agentModes, ['1']);
});

test('mergeCatalog handles empty entries', () => {
  assert.deepEqual(mergeCatalog([]), { count: 0, models: [] });
});

test('modelListPayload builds OpenAI /v1/models shape and falls back to auto', () => {
  const out = modelListPayload({
    count: 2,
    models: [
      { id: 'm1', name: 'Model One' },
      { id: 'm2', name: 'Model Two' },
    ],
  });
  assert.equal(out.object, 'list');
  assert.equal(out.has_more, false);
  assert.deepEqual(out.data, [
    { id: 'm1', object: 'model', display_name: 'Model One', created: 0, owned_by: 'doubao' },
    { id: 'm2', object: 'model', display_name: 'Model Two', created: 0, owned_by: 'doubao' },
  ]);

  const empty = modelListPayload({ count: 0, models: [] });
  assert.equal(empty.object, 'list');
  assert.equal(empty.has_more, false);
  assert.deepEqual(empty.data, [
    { id: 'auto', object: 'model', display_name: 'Auto', created: 0, owned_by: 'doubao' },
  ]);
});

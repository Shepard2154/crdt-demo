import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as Y from 'yjs';
import { seedJSON, documentJSON, snapshotJSON, restoreSnapshot } from '../src/document-json.mjs';

test('nested JSON including null, arrays and scalars round trips and restores', () => {
  const value = { title: 'Документ 🙂', enabled: true, zero: 0, empty: null, items: [{ nested: { values: [1, null, false, []] } }], metadata: {} };
  const doc = new Y.Doc();
  seedJSON(doc, value);
  const original = Y.encodeStateAsUpdate(doc);
  assert.deepEqual(documentJSON(doc), value);
  assert.deepEqual(snapshotJSON(original), value);
  doc.getMap('root').delete('items');
  doc.getMap('root').set('extra', 55);
  restoreSnapshot(doc, original);
  assert.deepEqual(documentJSON(doc), value);
  doc.destroy();
});

test('arbitrary shared root maps, arrays and text are exported and restored', () => {
  const doc = new Y.Doc();
  doc.getMap('form').set('nested', new Y.Map([['value', 42]]));
  doc.getArray('items').push([new Y.Map([['ok', true]])]);
  doc.getText('body').insert(0, 'text');
  const state = Y.encodeStateAsUpdate(doc);
  assert.deepEqual(snapshotJSON(state), { form: { nested: { value: 42 } }, items: [{ ok: true }], body: 'text' });
  doc.getMap('form').clear();
  doc.getArray('items').delete(0, 1);
  restoreSnapshot(doc, state);
  assert.deepEqual(doc.toJSON(), snapshotJSON(state));
  doc.destroy();
});

test('independent nested JSON edits merge across replicas', async () => {
  const { patchJSON } = await import('../src/document-json.mjs');
  const a = new Y.Doc();
  const b = new Y.Doc();
  seedJSON(a, { account: { name: 'Иван', active: false }, items: [{ amount: 1 }] });
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
  patchJSON(a.getMap('root'), { account: { name: 'Анна', active: false }, items: [{ amount: 1 }] });
  patchJSON(b.getMap('root'), { account: { name: 'Иван', active: true }, items: [{ amount: 2 }] });
  const stateA = Y.encodeStateAsUpdate(a);
  const stateB = Y.encodeStateAsUpdate(b);
  Y.applyUpdate(a, stateB);
  Y.applyUpdate(b, stateA);
  const expected = { account: { name: 'Анна', active: true }, items: [{ amount: 2 }] };
  assert.deepEqual(documentJSON(a), expected);
  assert.deepEqual(documentJSON(b), expected);
  a.destroy(); b.destroy();
});

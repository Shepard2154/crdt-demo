import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as Y from 'yjs';
import { createDocumentStore } from '../demo/store.mjs';
import { seedJSON } from '../src/document-json.mjs';
import { createServer } from '../src/server.mjs';
import { createIdentityLookup } from '../src/users.mjs';
import { accessTokenSecret, signAccessToken } from './auth-fixture.mjs';

const token = signAccessToken({ username: 'test-editor' });
const identity = createIdentityLookup({ accessTokenSecret });
const logger = { debug() {}, info() {}, warn() {}, error() {}, async close() {} };
const ready = store => {
  const state = store.getState();
  return state.connected && state.synced && !state.pending;
};

async function waitFor(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'stores did not synchronize');
    await delay(10);
  }
}

async function fixture(t, initial) {
  const dataDir = await mkdtemp(join(tmpdir(), 'zustand-crdt-'));
  const stores = [];
  if (initial) {
    const doc = new Y.Doc();
    seedJSON(doc, initial);
    await writeFile(join(dataDir, 'store.yjs'), Y.encodeStateAsUpdate(doc));
    doc.destroy();
  }
  const server = createServer({ port: 0, dataDir, identity, logger });
  t.after(async () => {
    for (const store of stores) store.getState().disconnect();
    await server.destroy();
    await rm(dataDir, { recursive: true, force: true });
  });
  await server.listen();
  const apiBase = 'http://127.0.0.1:' + server.httpServer.address().port;
  function create(options = {}) {
    const store = createDocumentStore({ documentId: 'store', apiBase,
      websocketUrl: apiBase.replace('http:', 'ws:') + '/hocuspocus', ...options });
    stores.push(store);
    return store;
  }
  return { create, apiBase };
}

test('Zustand actions synchronize nested JSON, preserve invalid drafts and export merged data', { timeout: 15_000 }, async t => {
  const initial = { profile: { name: 'Alice', city: 'Moscow' }, items: [{ id: 1 }], enabled: true };
  const { create } = await fixture(t, initial);
  const a = create();
  const b = create();
  let notifications = 0;
  a.subscribe(() => notifications++);
  await Promise.all([a.getState().connect(token), b.getState().connect(token)]);
  await waitFor(() => ready(a) && ready(b));
  assert.deepEqual(a.getState().json, initial);
  assert.deepEqual(b.getState().json, initial); // нет повторного предзаполнения массивов

  a.getState().edit('{ invalid');
  assert.equal(a.getState().inputValid, false);
  assert.deepEqual(a.getState().json, initial);
  assert.deepEqual(b.getState().json, initial);
  await a.getState().exportDocument();
  assert.equal(a.getState().result, null);

  // Два клиента изменяют разные вложенные поля до получения чужих операций.
  a.getState().edit(JSON.stringify({ ...initial, profile: { ...initial.profile, name: 'Bob' } }));
  b.getState().edit(JSON.stringify({ ...initial, profile: { ...initial.profile, city: 'Berlin' } }));
  const expected = { ...initial, profile: { name: 'Bob', city: 'Berlin' } };
  await waitFor(() => ready(a) && ready(b) && a.getState().json?.profile.city === 'Berlin' && b.getState().json?.profile.name === 'Bob');
  assert.deepEqual(a.getState().json, expected);
  assert.deepEqual(b.getState().json, expected);
  assert.equal(a.getState().inputValid, true);
  await a.getState().exportDocument();
  assert.deepEqual(JSON.parse(a.getState().result).json, expected);
  const settled = notifications;
  await delay(50);
  assert.equal(notifications, settled, 'remote operations must not cause an update loop');

  a.getState().disconnect();
  assert.equal(a.getState().value, '');
  await a.getState().connect(token);
  await waitFor(() => ready(a));
  assert.deepEqual(a.getState().json, expected);
});

test('text edits pass through the store, preserve Unicode and transform remote selection', { timeout: 15_000 }, async t => {
  const { create } = await fixture(t);
  const a = create();
  const b = create();
  await a.getState().connect('invalid');
  assert.equal(a.getState().loginRequired, true);
  a.getState().edit('must not sync');
  assert.equal(a.getState().value, '');
  await Promise.all([a.getState().connect(token), b.getState().connect(token)]);
  await waitFor(() => ready(a) && ready(b));
  a.getState().edit('Привет 🙂');
  await waitFor(() => ready(a) && ready(b) && b.getState().value === 'Привет 🙂');
  b.getState().setSelection({ start: 7, end: 9, direction: 'forward' });
  a.getState().edit('✨ Привет 🙂');
  await waitFor(() => b.getState().value === '✨ Привет 🙂');
  assert.deepEqual(b.getState().selection, { start: 9, end: 11, direction: 'forward' });
  b.getState().edit('✨ Привет 🙃');
  await waitFor(() => ready(a) && ready(b) && a.getState().value === '✨ Привет 🙃');
  await b.getState().exportDocument();
  assert.equal(JSON.parse(b.getState().result).text, '✨ Привет 🙃');
});

test('disconnect ignores a late authentication response without opening a connection', async () => {
  let resolve;
  const store = createDocumentStore({ documentId: 'store', websocketUrl: 'ws://unused',
    fetch: () => new Promise(done => { resolve = done; }) });
  const connecting = store.getState().connect(token);
  store.getState().disconnect();
  resolve({ ok: true, json: async () => ({ role: 'editor' }) });
  await connecting;
  assert.equal(store.getState().role, null);
  assert.equal(store.getState().connected, false);
  assert.equal(store.getState().connecting, false);
});

test('history, preview, restore and delivery are store actions with authenticated requests and head protection', { timeout: 15_000 }, async t => {
  const { create } = await fixture(t);
  const calls = [];
  const versions = [{ id: 2, revision: 2 }, { id: 1, revision: 1 }];
  const store = create({ fetch: async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    const parsed = new URL(url);
    calls.push({ path: parsed.pathname, params: parsed.searchParams, method: options.method });
    const data = {
      '/api/session': { role: 'restorer' },
      '/api/history': { versions, head: 2, next: 1 },
      '/api/version': { id: 1, revision: 1, json: { title: 'old' } },
      '/api/restore': { id: 3, revision: 3, restoredFrom: 1 },
      '/api/deliver': { id: 2 },
    }[parsed.pathname];
    return { ok: true, json: async () => data };
  } });
  await store.getState().connect(token);
  assert.deepEqual(store.getState().versions, versions);
  store.getState().selectVersion('1');
  await store.getState().previewVersion();
  assert.deepEqual(JSON.parse(store.getState().versionText), { title: 'old' });
  await store.getState().restoreVersion();
  const restore = calls.find(call => call.path === '/api/restore');
  assert.equal(restore.method, 'POST');
  assert.equal(restore.params.get('version'), '1');
  assert.equal(restore.params.get('head'), '2');
  assert.match(store.getState().historyStatus, /Создана версия 3/);
  await store.getState().deliverVersion();
  const deliver = calls.find(call => call.path === '/api/deliver');
  assert.equal(deliver.method, 'POST');
  assert.equal(deliver.params.get('version'), '2');
  assert.equal(deliver.params.get('head'), '2');
  assert.match(store.getState().historyStatus, /проверена и сохранена/);
  await store.getState().loadHistory(1);
  assert.equal(calls.at(-1).params.get('before'), '1');
  assert.equal(store.getState().historyBusy, false);
});

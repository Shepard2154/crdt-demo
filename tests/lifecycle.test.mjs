import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as httpServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as encoding from 'lib0/encoding';
import * as decoding from 'lib0/decoding';
import * as sync from 'y-protocols/sync';
import pg from 'pg';
import { connectPostgres } from '../postgres.mjs';
import { createServer } from '../server.mjs';
import { createLogger } from '../logging.mjs';
import { documentJSON } from '../document-json.mjs';
import { accessTokenSecret, signAccessToken } from './auth-fixture.mjs';

async function waitFor(condition, message) {
  const end = Date.now() + 6000;
  while (!await condition()) {
    if (Date.now() > end) assert.fail(message);
    await delay(15);
  }
}

test('delayed prefill, legacy protocol, batched versions, durable pending state, verified archive and expiration', { timeout: 30000 }, async () => {
  assert.ok(process.env.TEST_DATABASE_URL);
  const audit = [];
  const logger = createLogger({ write: record => audit.push(record) });
  const db = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const id = 'life-' + randomUUID();
  const initial = { title: 'Вложенный JSON', groups: [{ users: [{ name: 'Иван', flags: [true, null] }] }], count: 0 };
  let fetches = 0;
  const upstream = httpServer(async (_request, response) => {
    fetches++;
    await delay(160);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(initial));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const settings = {
    connectionString: process.env.TEST_DATABASE_URL,
    accessTokenSecret, restorerUsernames: ['reviewer'], logger,
    editorAccessToken: signAccessToken({ username: 'editor' }),
    restorerAccessToken: signAccessToken({ username: 'reviewer' }),
    versionDebounceMs: 300, maintenanceMs: 25,
    initialDocumentUrl: 'http://127.0.0.1:' + upstream.address().port + '/{id}',
  };
  let server;
  const clients = [];
  async function start() {
    // Tests use separate databases: advisory lock is intentionally exclusive.
    const postgres = await connectPostgres(settings);
    server = createServer({ postgres, logger, legacy: true, port: 0 });
    await server.listen();
  }
  function base() { return 'http://127.0.0.1:' + server.httpServer.address().port; }
  function connect() {
    const document = new Y.Doc();
    const provider = new HocuspocusProvider({ url: base().replace('http:', 'ws:') + '/hocuspocus', name: id, document, token: settings.editorAccessToken });
    clients.push(() => { provider.destroy(); document.destroy(); });
    return { document, provider };
  }
  async function api(path, params = {}, token = settings.restorerAccessToken) {
    const response = await fetch(base() + '/api/' + path + '?' + new URLSearchParams({ doc: id, ...params }), {
      method: path === 'deliver' || path === 'export' ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token },
    });
    return { status: response.status, body: await response.json() };
  }
  async function history() { return (await api('history')).body; }
  try {
    await start();
    const first = connect();
    const second = connect();
    await waitFor(() => first.provider.synced && second.provider.synced, 'delayed prefill never synced');
    assert.equal(fetches, 1);
    assert.deepEqual(documentJSON(first.document), initial);
    assert.deepEqual(documentJSON(second.document), initial);
    assert.equal((await history()).versions.length, 0);
    first.document.getMap('root').set('count', 1);
    first.document.getMap('root').set('count', 2);
    await waitFor(() => !first.provider.hasUnsyncedChanges && second.document.getMap('root').get('count') === 2, 'edits lost');
    await waitFor(async () => (await history()).versions.length === 1, 'batched version missing');
    await delay(400);
    assert.equal((await history()).versions.length, 1, 'idle document must not create versions');

    const legacy = new Y.Doc();
    const ws = new WebSocket(base().replace('http:', 'ws:') + '/' + id + '?accessToken=' + settings.editorAccessToken);
    clients.push(() => { ws.terminate(); legacy.destroy(); });
    ws.on('message', bytes => {
      const decoder = decoding.createDecoder(new Uint8Array(bytes));
      if (decoding.readVarUint(decoder) !== 0) return;
      const encoder = encoding.createEncoder();
      encoding.writeVarUint(encoder, 0);
      sync.readSyncMessage(decoder, encoder, legacy, 'remote');
      if (encoding.length(encoder) > 1) ws.send(encoding.toUint8Array(encoder));
    });
    await once(ws, 'open');
    const hello = encoding.createEncoder();
    encoding.writeVarUint(hello, 0); sync.writeSyncStep1(hello, legacy); ws.send(encoding.toUint8Array(hello));
    await waitFor(() => legacy.getMap('root').get('count') === 2, 'legacy client did not load');
    legacy.on('update', (update, origin) => {
      if (origin === 'remote') return;
      const encoder = encoding.createEncoder(); encoding.writeVarUint(encoder, 0); sync.writeUpdate(encoder, update); ws.send(encoding.toUint8Array(encoder));
    });
    legacy.getMap('root').get('groups').get(0).get('users').get(0).set('name', 'Мария');
    await waitFor(() => first.document.getMap('root').get('groups').get(0).get('users').get(0).get('name') === 'Мария', 'legacy edit not broadcast');
    // Stop before debounce expires; working state must survive and produce its version after restart.
    for (const close of clients.splice(0)) close();
    await server.destroy();
    server = undefined;
    await start();
    const reopened = connect();
    await waitFor(() => reopened.provider.synced, 'reopened document not synced');
    assert.equal(fetches, 1, 'prefill repeated after restart');
    assert.equal(documentJSON(reopened.document).groups[0].users[0].name, 'Мария');
    await waitFor(async () => (await history()).versions.length === 2, 'pending version lost on restart');
    const head = (await history()).head;
    assert.equal((await api('deliver', { version: head, head }, settings.editorAccessToken)).status, 403);
    assert.equal((await api('deliver', { version: head, head })).status, 200);
    assert.equal((await api('deliver', { version: head, head })).status, 200);
    assert.equal((await history()).versions[0].status, 'verified');
    assert.equal((await db.query('SELECT * FROM crdt_verified_documents WHERE version_id=$1', [head])).rowCount, 1);
    reopened.document.getMap('root').set('count', 3);
    await waitFor(async () => (await history()).versions.length === 3, 'new draft version missing');
    for (const close of clients.splice(0)) close();
    await server.destroy(); server = undefined;
    await start();
    await db.query("UPDATE crdt_documents SET created_at=clock_timestamp()-interval '6 days', expires_at=clock_timestamp()-interval '1 day' WHERE name=$1", [id]);
    await waitFor(async () => (await db.query('SELECT name FROM crdt_documents WHERE name=$1', [id])).rowCount === 0, 'expired document not removed');
    assert.equal((await db.query('SELECT id FROM crdt_document_versions WHERE document_name=$1', [id])).rowCount, 0);
    const { rows: [archived] } = await db.query('SELECT * FROM crdt_verified_documents WHERE version_id=$1', [head]);
    assert.equal(archived.payload.count, 2);
    assert.equal(archived.payload.groups[0].users[0].name, 'Мария');
    const log = audit.find(event => event.event === 'document.verified');
    assert.equal(log.actor_name, 'reviewer');
    assert.equal(log.version_id, head);
  } finally {
    for (const close of clients) close();
    await server?.destroy();
    await db.end();
    await new Promise(resolve => upstream.close(resolve));
  }
});

test('upgrade migrates old delivery queue into permanent PostgreSQL archive', async () => {
  const db = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  const name = 'migration-' + randomUUID();
  let store;
  try {
    const { rows: [version] } = await db.query(`INSERT INTO crdt_document_versions
      (document_name,state,revision,actor_id,actor_role,status,verified_by,verified_at)
      VALUES ($1,$2,1,'writer','editor','verified','reviewer',clock_timestamp()) RETURNING id`,
      [name, Buffer.from(Y.encodeStateAsUpdate(new Y.Doc()))]);
    await db.query(`CREATE TABLE crdt_delivery_outbox (
      version_id bigint PRIMARY KEY REFERENCES crdt_document_versions(id), document_name text NOT NULL,
      payload jsonb NOT NULL, actor_id text NOT NULL, actor_name text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(), delivered_at timestamptz, attempts integer DEFAULT 0)`);
    const payload = { nested: [{ value: null, name: 'Проверено' }] };
    await db.query('INSERT INTO crdt_delivery_outbox(version_id,document_name,payload,actor_id,actor_name) VALUES($1,$2,$3,$4,$5)',
      [version.id, name, JSON.stringify(payload), 'reviewer', 'Проверяющий']);
    store = await connectPostgres({ connectionString: process.env.TEST_DATABASE_URL, accessTokenSecret, restorerUsernames: ['reviewer'], logger: createLogger({ write() {} }) });
    assert.equal((await db.query("SELECT to_regclass('crdt_delivery_outbox') AS name")).rows[0].name, null);
    const archived = (await db.query('SELECT * FROM crdt_verified_documents WHERE version_id=$1', [version.id])).rows[0];
    assert.deepEqual(archived.payload, payload);
    assert.equal(archived.actor_name, 'Проверяющий');
    assert.equal(archived.revision, '1');
  } finally { await store?.close(); await db.end(); }
});

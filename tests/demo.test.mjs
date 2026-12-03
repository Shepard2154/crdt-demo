import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { Doc } from 'yjs';
import { createServer } from '../src/server.mjs';
import { createLogger } from '../src/logging.mjs';
import { createIdentityLookup } from '../src/users.mjs';
import { accessTokenSecret, signAccessToken } from './auth-fixture.mjs';

const identity = createIdentityLookup({ accessTokenSecret });
const accessToken = signAccessToken({ username: 'test-editor' });
const headers = { Authorization: 'Bearer ' + accessToken };

async function waitFor(predicate, description) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(description);
    await delay(20);
  }
}

test('two editors merge, then a new client restores the saved text', { timeout: 20_000 }, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hocuspocus-demo-'));
  const id = 'reopen';
  const clients = new Set();
  const logs = [];
  const logger = createLogger({ level: 'DEBUG', write: record => logs.push(record) });
  let server = createServer({ port: 0, dataDir, identity, logger });

  function connect() {
    const document = new Doc();
    const text = document.getText('body');
    assert.equal(text.toString(), '');
    const provider = new HocuspocusProvider({
      url: 'ws://127.0.0.1:' + server.httpServer.address().port + '/hocuspocus',
      name: id,
      document,
      token: accessToken,
    });
    const client = {
      text,
      provider,
      close() {
        provider.destroy();
        document.destroy();
        clients.delete(client);
      },
    };
    clients.add(client);
    return client;
  }

  function ready(client) {
    return client.provider.synced && !client.provider.hasUnsyncedChanges;
  }

  async function checkRestored(expected) {
    const client = connect();
    await waitFor(() => ready(client), 'new client did not sync');
    assert.equal(client.text.toString(), expected);

    const base = 'http://127.0.0.1:' + server.httpServer.address().port;
    assert.equal((await fetch(base + '/api/session')).status, 401);
    assert.equal((await fetch(base + '/api/session', { headers: { Authorization: 'Bearer test-editor' } })).status, 401);
    assert.deepEqual(await (await fetch(base + '/api/session?doc=' + id, { headers })).json(), { username: 'test-editor', role: 'editor' });
    const page = await fetch(base);
    assert.match(await page.text(), /\/client\.js/);
    const bundle = await fetch(base + '/client.js');
    assert.equal(bundle.status, 200);
    await bundle.arrayBuffer();
    const response = await fetch(base + '/api/export?doc=' + id, { method: 'POST', headers });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { id, text: expected, json: { body: expected } });
    client.close();
  }

  try {
    await server.listen();
    const first = connect();
    const second = connect();
    await waitFor(() => ready(first) && ready(second), 'editors did not sync');

    first.text.insert(0, 'Первый ✍️\n');
    second.text.insert(0, 'Второй 🙂\n');
    await waitFor(() => {
      const current = first.text.toString();
      return current.includes('Первый') && current.includes('Второй') &&
        current === second.text.toString() && ready(first) && ready(second);
    }, 'both changes did not merge');

    const expected = first.text.toString();
    first.close();
    second.close();
    await waitFor(() => !server.hocuspocus.documents.has(id), 'server did not unload document');
    await checkRestored(expected);
    await server.destroy();

    const diagnostics = logs.filter(record => record.event === 'hocuspocus.log');
    for (const message of ['Upgrading connection', 'New connection to "reopen"', 'Document "reopen" changed.']) {
      assert.ok(diagnostics.some(record => record.message.includes(message)), message);
    }
    assert.ok(diagnostics.every(record => record.level === 'DEBUG'));
    assert.ok(diagnostics.every(record => !/Incoming HTTP|Loaded document|Connection to .* closed|Shut down|Store "/.test(record.message)));
    assert.ok(!JSON.stringify(logs).includes(accessToken));

    server = createServer({ port: 0, dataDir, identity });
    await server.listen();
    await checkRestored(expected);
  } finally {
    for (const client of clients) client.close();
    await server.destroy();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test('dynamic resolver scopes HTTP privileges by document and applies revocation without a new token', async t => {
  const grants = new Map([['first', 'restorer']]);
  const calls = [];
  const postgres = {
    async history(id) { calls.push(['history', id]); return { versions: [] }; },
    async preview(id) { calls.push(['version', id]); return {}; },
    async restore(_instance, id) { calls.push(['restore', id]); return { status: 200, body: {} }; },
    async verify(id) { calls.push(['deliver', id]); return { status: 200, body: {} }; },
    async close() {},
  };
  const logger = createLogger({ write() {} });
  const server = createServer({ port: 0, postgres, identity, logger,
    async resolveRole({ documentId, username }) {
      assert.equal(username, 'test-editor');
      if (documentId === 'failure') throw new Error('Role service unavailable');
      if (documentId === 'invalid') return 'admin';
      if (documentId === 'denied') return null;
      return grants.get(documentId) ?? 'editor';
    },
  });
  t.after(() => server.destroy());
  await server.listen();
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  const api = (path, doc) => fetch(base + '/api/' + path + '?' + new URLSearchParams({ doc, version: '1', head: '1' }), {
    headers, method: path === 'restore' || path === 'deliver' ? 'POST' : 'GET',
  });
  assert.equal((await fetch(base + '/api/session', { headers })).status, 400);
  assert.equal((await (await api('session', 'first')).json()).role, 'restorer');
  assert.equal((await (await api('session', 'second')).json()).role, 'editor');
  for (const path of ['history', 'version', 'restore', 'deliver']) {
    assert.equal((await api(path, 'first')).status, 200);
    assert.equal((await api(path, 'second')).status, 403);
  }
  grants.delete('first');
  grants.set('second', 'restorer');
  assert.equal((await (await api('session', 'first')).json()).role, 'editor');
  for (const path of ['history', 'version', 'restore', 'deliver']) {
    assert.equal((await api(path, 'first')).status, 403);
    assert.equal((await api(path, 'second')).status, 200);
    assert.equal((await api(path, 'failure')).status, 500);
    assert.equal((await api(path, 'invalid')).status, 500);
    assert.equal((await api(path, 'denied')).status, 403);
  }
  assert.equal(calls.length, 8, 'denied requests must not reach storage');
});

test('open WebSocket uses the current document role in audit after reassignment', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hocuspocus-roles-'));
  let role = 'restorer';
  const records = [];
  const server = createServer({ port: 0, dataDir, identity,
    resolveRole: async () => role,
    logger: createLogger({ write: record => records.push(record) }),
  });
  const document = new Doc();
  let provider;
  t.after(async () => {
    provider?.destroy();
    document.destroy();
    await server.destroy();
    await rm(dataDir, { recursive: true, force: true });
  });
  await server.listen();
  provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:' + server.httpServer.address().port + '/hocuspocus',
    name: 'roles', document, token: accessToken,
  });
  await waitFor(() => provider.synced, 'WebSocket did not sync');
  const text = document.getText('body');
  text.insert(0, 'a');
  await waitFor(() => records.some(r => r.event === 'document.file_saved' && r.actor_role === 'restorer'), 'initial role missing');
  role = 'editor';
  text.insert(1, 'b');
  await waitFor(() => records.some(r => r.event === 'document.file_saved' && r.actor_role === 'editor'), 'revoked role remained cached');
});

for (const denial of ['revoked', 'unavailable', 'invalid']) {
  test(`open WebSocket stops receiving broadcasts when document access is ${denial}`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), 'hocuspocus-revocation-'));
    let denied = false;
    const server = createServer({ port: 0, dataDir, identity,
      resolveRole: async ({ username }) => {
        if (denied && username === 'reader') {
          if (denial === 'unavailable') throw new Error('Role service unavailable');
          return denial === 'invalid' ? 'admin' : null;
        }
        return 'editor';
      },
      logger: createLogger({ write() {} }),
    });
    const clients = [];
    t.after(async () => {
      for (const { provider, document } of clients) { provider.destroy(); document.destroy(); }
      await server.destroy();
      await rm(dataDir, { recursive: true, force: true });
    });
    await server.listen();
    for (const username of ['reader', 'writer']) {
      const document = new Doc();
      const provider = new HocuspocusProvider({
        url: 'ws://127.0.0.1:' + server.httpServer.address().port,
        name: 'revocation', document, token: signAccessToken({ username }),
      });
      clients.push({ provider, document });
    }
    const [reader, writer] = clients;
    await waitFor(() => clients.every(c => c.provider.synced && !c.provider.hasUnsyncedChanges), 'clients did not sync');
    writer.document.getText('body').insert(0, 'public');
    await waitFor(() => reader.document.getText('body').toString() === 'public' &&
      !writer.provider.hasUnsyncedChanges, 'initial broadcast missing');
    const room = server.hocuspocus.documents.get('revocation');
    const readerConnection = room.getConnections().find(c => c.context.actor.id === 'reader');
    denied = true;
    writer.document.getText('body').insert(6, ' secret');
    await waitFor(() => !room.hasConnection(readerConnection) && !writer.provider.hasUnsyncedChanges,
      'denied reader remained subscribed');
    assert.equal(reader.document.getText('body').toString(), 'public');
    assert.equal(room.getText('body').toString(), 'public secret');
  });
}

test('JWT expiration disconnects an idle WebSocket and blocks subsequent edits and broadcasts', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'hocuspocus-expiry-'));
  const server = createServer({ port: 0, dataDir, identity, logger: createLogger({ write() {} }) });
  const document = new Doc();
  const writerDocument = new Doc();
  let provider;
  let writer;
  t.after(async () => {
    provider?.destroy();
    writer?.destroy();
    document.destroy();
    writerDocument.destroy();
    await server.destroy();
    await rm(dataDir, { recursive: true, force: true });
  });
  await server.listen();
  const token = signAccessToken({ username: 'expiring', exp: Date.now() / 1000 + 1 });
  provider = new HocuspocusProvider({
    url: 'ws://127.0.0.1:' + server.httpServer.address().port,
    name: 'expiry', document, token,
  });
  writer = new HocuspocusProvider({
    url: 'ws://127.0.0.1:' + server.httpServer.address().port,
    name: 'expiry', document: writerDocument, token: accessToken,
  });
  await waitFor(() => provider.synced && !provider.hasUnsyncedChanges && writer.synced &&
    !writer.hasUnsyncedChanges, 'clients did not sync');
  const room = server.hocuspocus.documents.get('expiry');
  const connection = room.getConnections().find(c => c.context.actor.id === 'expiring');
  await waitFor(() => !room.hasConnection(connection), 'expired idle connection remained subscribed');
  assert.equal(identity(token), null);
  document.getText('body').insert(0, 'expired edit');
  writerDocument.getText('body').insert(0, 'server edit');
  await waitFor(() => !writer.hasUnsyncedChanges && room.getText('body').toString() === 'server edit',
    'valid writer could not edit after another token expired');
  assert.equal(room.getText('body').toString(), 'server edit');
  assert.equal(document.getText('body').toString(), 'expired edit');
});

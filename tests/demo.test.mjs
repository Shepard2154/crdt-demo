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
  let server = createServer({ port: 0, dataDir, logger });

  function connect() {
    const document = new Doc();
    const text = document.getText('body');
    assert.equal(text.toString(), '');
    const provider = new HocuspocusProvider({
      url: 'ws://127.0.0.1:' + server.httpServer.address().port + '/hocuspocus',
      name: id,
      document,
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
    assert.equal((await fetch(base + '/api/session')).status, 400);
    assert.deepEqual(await (await fetch(base + '/api/session?doc=' + id)).json(), { document: id });
    assert.equal((await fetch(base)).status, 404);
    assert.equal((await fetch(base + '/client.js')).status, 404);
    assert.deepEqual(await (await fetch(base + '/health')).json(), { status: 'ok' });
    const response = await fetch(base + '/api/export?doc=' + id, { method: 'POST' });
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

    server = createServer({ port: 0, dataDir });
    await server.listen();
    await checkRestored(expected);
  } finally {
    for (const client of clients) client.close();
    await server.destroy();
    await rm(dataDir, { recursive: true, force: true });
  }
});


test('all HTTP operations are available without credentials or roles', async t => {
  const calls = [];
  const postgres = {
    close: async () => {},
    history: async id => { calls.push(['history', id]); return { versions: [], head: '2' }; },
    version: async () => null,
    verify: async (id, version, head, actor) => { calls.push(['deliver', id, version, head, actor.id]); return { status: 200, body: { id: version } }; },
    restore: async (_server, id, version, head, context) => { calls.push(['restore', id, version, head, context.actor.id]); return { status: 200, body: { id: '3' } }; },
  };
  const server = createServer({ port: 0, postgres, logger: createLogger({ write() {} }) });
  await server.listen();
  t.after(() => server.destroy());
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  for (const [path, method] of [['history', 'GET'], ['restore', 'POST'], ['deliver', 'POST']]) {
    const response = await fetch(base + '/api/' + path + '?doc=any-document&version=1&head=2', { method });
    assert.equal(response.status, 200, path);
  }
  assert.deepEqual(calls, [['history', 'any-document'], ['restore', 'any-document', '1', '2', 'operator'], ['deliver', 'any-document', '1', '2', 'operator']]);
  assert.equal((await fetch(base + '/api/history?doc=../../invalid')).status, 400);
});

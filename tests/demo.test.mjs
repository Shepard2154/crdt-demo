import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { Doc } from 'yjs';
import { createServer } from '../src/server.mjs';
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
  let server = createServer({ port: 0, dataDir, identity });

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
    assert.deepEqual(await (await fetch(base + '/api/session', { headers })).json(), { username: 'test-editor', role: 'editor' });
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

    server = createServer({ port: 0, dataDir, identity });
    await server.listen();
    await checkRestored(expected);
  } finally {
    for (const client of clients) client.close();
    await server.destroy();
    await rm(dataDir, { recursive: true, force: true });
  }
});

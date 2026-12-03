import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { Doc } from 'yjs';
import { createServer } from '../src/server.mjs';
import { connectPostgres } from '../src/postgres.mjs';
import { createLogger } from '../src/logging.mjs';
import { accessTokenSecret, signAccessToken } from './auth-fixture.mjs';

test('PostgreSQL history, role checks, live rollback and reload', { timeout: 30_000 }, async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'Use a dedicated PostgreSQL database via TEST_DATABASE_URL');
  const audit = [];
  const logger = createLogger({ write: record => audit.push(record) });
  const settings = {
    connectionString: process.env.TEST_DATABASE_URL,
    versionDebounceMs: 0,
    accessTokenSecret,
    logger,
    editorAccessToken: signAccessToken({ username: 'writer-42' }),
    restorerAccessToken: signAccessToken({ username: 'operator-17' }),
  };
  const id = 'test-' + randomUUID();
  const clients = [];
  let server;

  async function start() {
    const postgres = await connectPostgres(settings);
    await postgres.setDocumentRestorers(id, ['operator-17']);
    server = createServer({ port: 0, postgres, logger });
    await server.listen();
  }

  function base() {
    return 'http://127.0.0.1:' + server.httpServer.address().port;
  }

  function editor(token) {
    const document = new Doc();
    const text = document.getText('body');
    const provider = new HocuspocusProvider({
      url: base().replace('http:', 'ws:'),
      name: id,
      document,
      token,
    });
    clients.push(() => {
      provider.destroy();
      document.destroy();
    });
    return { text, provider };
  }

  async function waitFor(condition, description) {
    const end = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > end) assert.fail(description);
      await delay(20);
    }
  }

  function ready({ provider }) {
    return provider.synced && !provider.hasUnsyncedChanges;
  }

  async function api(path, { method = 'GET', token = settings.restorerAccessToken, ...params } = {}) {
    const response = await fetch(base() + '/api/' + path + '?' + new URLSearchParams({ doc: id, ...params }), {
      method,
      headers: token ? { Authorization: 'Bearer ' + token } : {},
    });
    return { status: response.status, body: await response.json() };
  }

  try {
    await start();
    await assert.rejects(connectPostgres(settings), /already using this database/);
    assert.equal((await api('history', { token: '' })).status, 401);
    assert.equal((await api('history', { token: settings.editorAccessToken })).status, 403);
    const first = editor(settings.editorAccessToken);
    const second = editor(settings.editorAccessToken);
    await waitFor(() => ready(first) && ready(second), 'editors did not sync');
    assert.equal((await api('history')).body.versions.length, 0);

    first.text.insert(0, 'Черновик');
    await waitFor(() => ready(first) && second.text.toString() === 'Черновик', 'first edit not synced');
    const initial = (await api('history')).body;
    assert.equal(initial.versions.length, 1);
    assert.equal(initial.versions[0].revision, '1');
    assert.equal(initial.versions[0].actor_id, 'writer-42');
    const original = initial.head;

    // Both updates are outstanding at once, from independent documents.
    first.text.insert(first.text.length, ' A');
    second.text.insert(second.text.length, ' B');
    await waitFor(() => ready(first) && ready(second) &&
      first.text.toString() === second.text.toString() &&
      first.text.toString().includes(' A') && first.text.toString().includes(' B'),
    'concurrent edits not merged');

    const latest = (await api('history')).body;
    assert.equal(latest.versions.length, 3);
    assert.deepEqual((await api('version', { version: original })).body, { id: original, text: 'Черновик', json: { body: 'Черновик' }, revision: '1' });
    assert.equal((await api('restore', {
      method: 'POST', token: settings.editorAccessToken, version: original, head: latest.head,
    })).status, 403);
    assert.equal((await api('restore', {
      method: 'POST', version: original, head: original,
    })).status, 409);

    const result = await api('restore', { method: 'POST', version: original, head: latest.head });
    assert.equal(result.status, 200);
    assert.equal(result.body.restoredFrom, original);
    assert.equal(result.body.revision, '4');
    const rollbackLog = audit.find(event => event.event === 'document.restored');
    const httpLog = audit.find(event => event.event === 'http.request' &&
      event.request_id === rollbackLog.request_id);
    assert.equal(rollbackLog.actor_id, 'operator-17');
    assert.equal(rollbackLog.restored_from_revision, '1');
    assert.equal(httpLog.http_status, 200);
    assert.equal(httpLog.revision, '4');
    assert.ok(!JSON.stringify(audit).includes(settings.restorerAccessToken));
    await waitFor(() => [first, second].every(client => client.text.toString() === 'Черновик'),
      'live clients did not receive restoration');

    const history = (await api('history')).body;
    assert.equal(history.versions.length, 4);
    assert.equal(history.head, result.body.id);
    assert.equal(history.versions[0].restored_from, original);
    assert.equal(history.versions[0].actor_id, 'operator-17');
    assert.equal((await api('history', { before: history.head })).body.versions.length, 3);
    assert.deepEqual((await api('export', { method: 'POST' })).body, { id, text: 'Черновик', json: { body: 'Черновик' } });

    for (const close of clients.splice(0)) close();
    await server.destroy();
    server = undefined;
    await start();
    const reopened = editor(settings.editorAccessToken);
    await waitFor(() => ready(reopened), 'new client did not sync');
    assert.equal(reopened.text.toString(), 'Черновик');
    assert.equal((await api('history')).body.versions.length, 4);
  } finally {
    for (const close of clients) close();
    await server?.destroy();
  }
});

test('document assignments persist, update atomically and revoke privileges at the next HTTP request', async t => {
  const id = 'roles-' + randomUUID();
  const other = 'other-' + randomUUID();
  const logger = createLogger({ write() {} });
  const postgres = await connectPostgres({ connectionString: process.env.TEST_DATABASE_URL, accessTokenSecret, logger });
  let server = createServer({ port: 0, postgres, logger });
  t.after(() => server.destroy());
  await server.listen();
  const token = signAccessToken({ username: 'reviewer', role: 'restorer' });
  const headers = { Authorization: 'Bearer ' + token };
  const api = (path, doc = id, method = 'GET') => fetch(
    'http://127.0.0.1:' + server.httpServer.address().port + '/api/' + path + '?' +
      new URLSearchParams({ doc, version: '1', head: '1' }), { headers, method });
  assert.equal((await api('history')).status, 403);
  await postgres.setDocumentRestorers(id, ['reviewer', 'reviewer', 'another']);
  assert.equal((await api('history')).status, 200);
  assert.equal((await api('history', other)).status, 403);
  assert.equal((await (await api('session')).json()).role, 'restorer');
  await assert.rejects(postgres.setDocumentRestorers(id, ['reviewer', 'bad\nname']), /Invalid/);
  assert.equal((await api('history')).status, 200, 'invalid update must leave assignments unchanged');
  await postgres.setDocumentRestorers(id, ['another']);
  for (const [path, method] of [['history', 'GET'], ['version', 'GET'], ['restore', 'POST'], ['deliver', 'POST']]) {
    assert.equal((await api(path, id, method)).status, 403);
  }
  await postgres.setDocumentRestorers(id, ['reviewer']);
  await server.destroy();
  const reopened = await connectPostgres({ connectionString: process.env.TEST_DATABASE_URL, accessTokenSecret, logger });
  server = createServer({ port: 0, postgres: reopened, logger });
  await server.listen();
  assert.equal((await api('history')).status, 200, 'assignments must survive server restart');
  await reopened.setDocumentRestorers(id, []);
  assert.equal((await api('history')).status, 403);
  assert.equal(await reopened.resolveRole({ documentId: id, username: 'another' }), 'editor');
});

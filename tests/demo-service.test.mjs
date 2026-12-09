import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { Doc } from 'yjs';
import { createDemoServer } from '../demo/server.mjs';
import { createServer } from '../src/server.mjs';
import { createIdentityLookup } from '../src/users.mjs';
import { signAccessToken } from './auth-fixture.mjs';

test('standalone demo serves UI and proxies authenticated HTTP and WebSocket to a separate sync server', { timeout: 10000 }, async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'demo-service-'));
  const sync = createServer({ port: 0, dataDir, identity: createIdentityLookup({ verifySignature: false }) });
  await sync.listen();
  const demo = createDemoServer({ syncServerUrl: 'http://127.0.0.1:' + sync.httpServer.address().port });
  demo.listen(0, '127.0.0.1');
  await once(demo, 'listening');
  const base = 'http://127.0.0.1:' + demo.address().port;
  const doc = new Doc();
  let provider;
  t.after(async () => { provider?.destroy(); doc.destroy(); await demo.stop(); await sync.destroy(); await rm(dataDir, { recursive: true }); });
  assert.match(await (await fetch(base)).text(), /client.js/);
  assert.equal((await fetch(base + '/api/session?doc=demo')).status, 401);
  const token = signAccessToken({ username: 'demo-user' }, 'not-the-signing-key');
  const session = await fetch(base + '/api/session?doc=demo', { headers: { Authorization: 'Bearer ' + token } });
  assert.equal(session.status, 200);
  assert.equal((await session.json()).username, 'demo-user');
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Demo WebSocket did not sync')), 4000);
    provider = new HocuspocusProvider({ url: base.replace('http:', 'ws:') + '/hocuspocus', name: 'demo', document: doc, token,
      onSynced: () => { clearTimeout(timer); resolve(); },
    });
  });
  assert.equal(provider.synced, true);
});

test('demo can start without sync server and reports upstream failures', async t => {
  const demo = createDemoServer({ syncServerUrl: 'http://127.0.0.1:1' });
  demo.listen(0, '127.0.0.1');
  await once(demo, 'listening');
  t.after(() => demo.stop());
  const base = 'http://127.0.0.1:' + demo.address().port;
  assert.equal((await fetch(base)).status, 200);
  const response = await fetch(base + '/api/session?doc=demo');
  assert.equal(response.status, 502);
  assert.match((await response.json()).error, /SYNC_SERVER_URL/);
});

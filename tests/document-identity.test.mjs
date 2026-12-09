import { test } from 'node:test';
import assert from 'node:assert/strict';
import { documentName, documentLocation, initialDocumentURL, validDocumentName } from '../src/document-identity.mjs';

test('bucket and key round-trip without collisions or query injection', () => {
  const bucket = 'reports';
  const key = 'folder/Документ + &?#.json';
  const name = documentName(bucket, key);
  assert.deepEqual(documentLocation(name), { bucket, key });
  const url = new URL(initialDocumentURL('http://backend/documents?bucket={bucket}&key={key}', name));
  assert.equal(url.searchParams.get('bucket'), bucket);
  assert.equal(url.searchParams.get('key'), key);
  assert.equal([...url.searchParams].length, 2);
  assert.notEqual(documentName('a', 'b/c'), documentName('a/b', 'c'));
  assert.equal(validDocumentName(name), true);
  for (const invalid of ['bucket=a', 'bucket=a&key=', 'key=b&bucket=a', 'bucket=a&key=b&key=c']) {
    assert.equal(validDocumentName(invalid), false);
  }
  assert.throws(() => initialDocumentURL('http://backend', 'old-id'));
  assert.equal(validDocumentName('old-id'), true);
});

test('HTTP bucket/key addresses the same canonical room as WebSocket clients', async t => {
  const { createServer } = await import('../src/server.mjs');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'crdt-location-'));
  const seen = [];
  const server = createServer({ port: 0, dataDir: directory,
    identity: () => ({ id: 'tester', name: 'tester' }),
    resolveRole: ({ documentId }) => { seen.push(documentId); return 'editor'; },
  });
  t.after(async () => { await server.destroy(); rmSync(directory, { recursive: true }); });
  await server.listen();
  const base = 'http://127.0.0.1:' + server.httpServer.address().port;
  const name = documentName('bucket', 'folder/file &.json');
  assert.equal((await fetch(base + '/api/session?' + name)).status, 200);
  assert.equal((await fetch(base + '/api/session?' + new URLSearchParams({ doc: name }))).status, 200);
  assert.deepEqual(seen, [name, name]);
  assert.equal((await fetch(base + '/api/session?bucket=bucket')).status, 400);
});

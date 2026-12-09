import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { runtimeSecret } from '../src/runtime-secret.mjs';

test('generated signing secret persists and environment override is respected', () => {
  const previous = process.env.ACCESS_TOKEN_SECRET;
  const directory = mkdtempSync(join(tmpdir(), 'crdt-secret-'));
  const url = pathToFileURL(directory + '/');
  try {
    delete process.env.ACCESS_TOKEN_SECRET;
    const first = runtimeSecret(url);
    assert.match(first, /^[a-f0-9]{96}$/);
    assert.equal(runtimeSecret(url), first);
    assert.equal(statSync(new URL('access-token-secret', url)).mode & 0o777, 0o600);
    process.env.ACCESS_TOKEN_SECRET = 'existing-shared-secret-at-least-32-bytes';
    assert.equal(runtimeSecret(url), process.env.ACCESS_TOKEN_SECRET);
    delete process.env.ACCESS_TOKEN_SECRET;
    assert.equal(runtimeSecret(url), first);
  } finally {
    if (previous === undefined) delete process.env.ACCESS_TOKEN_SECRET;
    else process.env.ACCESS_TOKEN_SECRET = previous;
    rmSync(directory, { recursive: true });
  }
});

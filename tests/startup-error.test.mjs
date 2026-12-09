import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { startupError } from '../src/startup-error.mjs';

test('permission errors identify the stage, operation, path and remedy', () => {
  const error = Object.assign(new Error("EACCES: permission denied, open '/app/data/file.yjs'"), {
    code: 'EACCES', path: '/app/data/file.yjs', syscall: 'open',
  });
  const details = startupError(error, 'DATA_DIR', {});
  assert.equal(details.error_path, '/app/data/file.yjs');
  assert.equal(details.error_operation, 'open');
  assert.equal(details.startup_stage, 'DATA_DIR');
  assert.match(details.error_message, /permission denied/);
  assert.match(details.error_hint, /uid 1000/);
  assert.match(details.logs, /docker compose logs/);
});

test('startup diagnostics redact passwords, tokens and database URLs', () => {
  const details = startupError(new Error('postgres://user:password@db failed; shared-secret; signoz-password'), 'database', {
    ACCESS_TOKEN_SECRET: 'shared-secret', SIGNOZ_PASSWORD: 'signoz-password',
  });
  const result = JSON.stringify(details);
  assert.ok(!result.includes('shared-secret'));
  assert.ok(!result.includes('signoz-password'));
  assert.ok(!result.includes('user:password'));
});

test('CLI reports configuration failures even before logger initialization', () => {
  for (const [extra, expected] of [
    [{ SIGNOZ_ENABLED: 'invalid' }, /SIGNOZ_ENABLED must be true or false/],
    [{ SIGNOZ_ENABLED: 'true', SIGNOZ_LOGIN: 'incomplete', SIGNOZ_PASSWORD: '', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://localhost:4318/v1/logs' }, /Configure both SIGNOZ_LOGIN/],
  ]) {
    const result = spawnSync(process.execPath, ['src/server.mjs'], {
      encoding: 'utf8', env: { ...process.env, ...extra }, timeout: 5000,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr + result.stdout, expected);
    assert.match(result.stderr + result.stdout, /startup_stage/);
  }
});

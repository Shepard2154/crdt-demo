import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createLogger } from '../src/logging.mjs';

test('logs go to stdout and OTLP/HTTP with audit attributes', { timeout: 10_000 }, async () => {
  const received = [];
  const collector = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    received.push({ url: request.url, headers: request.headers, body: Buffer.concat(chunks) });
    response.writeHead(200, { 'Content-Type': 'application/x-protobuf' });
    response.end();
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');

  const original = { ...process.env };
  process.env.SIGNOZ_ENABLED = 'true';
  process.env.SIGNOZ_LOGIN = 'corporate-agent';
  process.env.SIGNOZ_PASSWORD = 'password:with:colons';
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT =
    'http://127.0.0.1:' + collector.address().port + '/v1/logs';
  try {
    const stdout = [];
    const logger = createLogger({ write: record => stdout.push(record), level: 'INFO', serviceName: 'crdt-test' });
    logger.debug('ignored');
    logger.info('document.restored', {
      actor_id: 'operator-1', document_id: 'report', revision: '4', restored_from_revision: '2',
    });
    await logger.close();

    assert.equal(stdout.length, 1);
    assert.equal(stdout[0].event, 'document.restored');
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/v1/logs');
    assert.equal(received[0].headers.authorization, 'Basic ' + Buffer.from('corporate-agent:password:with:colons').toString('base64'));
    assert.ok(!JSON.stringify(stdout).includes('password:with:colons'));
    process.env.SIGNOZ_ENABLED = 'false';
    const disabled = createLogger({ write: record => stdout.push(record) });
    disabled.info('stdout.only');
    await disabled.close();
    assert.equal(received.length, 1);
    assert.equal(stdout.at(-1).event, 'stdout.only');
    assert.equal(received[0].headers['content-type'], 'application/x-protobuf');
    for (const value of ['crdt-test', 'document.restored', 'actor_id', 'operator-1', 'restored_from_revision']) {
      assert.ok(received[0].body.includes(Buffer.from(value)), value);
    }
    process.env.SIGNOZ_ENABLED = 'true';
    delete process.env.SIGNOZ_LOGIN;
    delete process.env.SIGNOZ_PASSWORD;
    const unauthenticated = createLogger({ write: record => stdout.push(record) });
    unauthenticated.info('collector.without.auth');
    await unauthenticated.close();
    assert.equal(received.length, 2);
    assert.equal(received[1].headers.authorization, undefined);
    process.env.SIGNOZ_LOGIN = 'incomplete';
    assert.throws(() => createLogger(), /Configure both SIGNOZ_LOGIN/);
  } finally {
    for (const key of ['SIGNOZ_ENABLED', 'SIGNOZ_LOGIN', 'SIGNOZ_PASSWORD', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT']) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
    await new Promise(resolve => collector.close(resolve));
  }
});

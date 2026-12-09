import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdentityLookup } from '../src/users.mjs';
import { accessTokenSecret, signAccessToken } from './auth-fixture.mjs';

const identity = createIdentityLookup({ accessTokenSecret });
test('verified username becomes audit identity; JWT cannot grant document privileges', () => {
  assert.deepEqual(identity(signAccessToken({ username: 'writer', role: 'restorer' })), {
    id: 'writer', name: 'writer', role: 'editor',
  });
  assert.equal(identity(signAccessToken({ username: 'reviewer', role: 'restorer' })).role, 'editor');
});
test('unsigned, modified, wrongly signed and unsupported accessTokens are rejected', () => {
  const valid = signAccessToken({ username: 'writer' });
  const [header, , signature] = valid.split('.');
  const tampered = Buffer.from(JSON.stringify({ username: 'reviewer' })).toString('base64url');
  for (const token of [null, '', 'test-editor', 'x'.repeat(16385), valid + '.extra',
    header + '.' + tampered + '.' + signature,
    signAccessToken({ username: 'writer' }, 'wrong-secret'),
    signAccessToken({ username: 'writer' }, accessTokenSecret, { alg: 'none' }),
    signAccessToken({ username: 'writer' }, accessTokenSecret, { alg: 'HS512' }),
    signAccessToken({ username: 'writer' }, accessTokenSecret, { alg: 'HS256', crit: ['unknown'] }),
    header + '.' + tampered + '.invalid',
  ]) assert.equal(identity(token), null);
});
test('expired, premature and malformed claims fail closed', () => {
  const now = Date.now() / 1000;
  for (const claims of [null, [], { username: 'writer', exp: now - 1 },
    { username: 'writer', nbf: now + 60 }, { username: 'writer', exp: '9999999999' },
    { username: 'writer', nbf: null }, {}, { username: 1 }, { username: ' ' },
    { username: 'writer\n' }, { username: 'a'.repeat(129) },
  ]) assert.equal(identity(signAccessToken(claims)), null);
  assert.ok(identity(signAccessToken({ username: 'writer', exp: now + 60, nbf: now - 60 })));
  assert.equal(identity(signAccessToken({ username: 'writer', exp: now + 60 })).expiresAt, (now + 60) * 1000);
});
test('missing or short signing secret prevents startup', () => {
  for (const secret of [undefined, '', 'short']) {
    assert.throws(() => createIdentityLookup({ accessTokenSecret: secret }), /ACCESS_TOKEN_SECRET/);
  }
});

test('decode-only mode needs no secret and accepts unverified payloads without granting token roles', () => {
  const decodeOnly = createIdentityLookup({ verifySignature: false });
  const token = signAccessToken({ username: 'writer', role: 'restorer', exp: 1 }, 'any-password');
  assert.deepEqual(decodeOnly(token), { id: 'writer', name: 'writer', role: 'editor' });
  const [header, payload] = token.split('.');
  assert.equal(decodeOnly(header + '.' + payload + '.').id, 'writer');
  for (const invalid of ['', 'bad', 'a.b.c', signAccessToken({}), signAccessToken({ username: 42 })]) {
    assert.equal(decodeOnly(invalid), null);
  }
});

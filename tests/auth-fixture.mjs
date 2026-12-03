import { createHmac } from 'node:crypto';

export const accessTokenSecret = 'test-only-secret-at-least-32-bytes-long';
export function signAccessToken(claims, secret = accessTokenSecret, header = { alg: 'HS256', typ: 'JWT' }) {
  const data = [header, claims].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).join('.');
  return data + '.' + createHmac('sha256', secret).update(data).digest('base64url');
}

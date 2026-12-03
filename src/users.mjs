import { createHmac, timingSafeEqual } from 'node:crypto';

const roles = new Set(['editor', 'restorer']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function decode(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('Invalid JWT encoding');
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) throw new Error('Invalid JWT encoding');
  return bytes;
}

export function createIdentityLookup({ accessTokenSecret, restorerUsernames = [] }) {
  if (typeof accessTokenSecret !== 'string' || Buffer.byteLength(accessTokenSecret) < 32) {
    throw new Error('Configure ACCESS_TOKEN_SECRET: HS256 requires at least 32 bytes');
  }
  if (!Array.isArray(restorerUsernames) || restorerUsernames.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('Invalid restorer usernames');
  }
  const restorers = new Set(restorerUsernames);
  return accessToken => {
    try {
      if (typeof accessToken !== 'string' || accessToken.length > 16384) return null;
      const parts = accessToken.split('.');
      if (parts.length !== 3) return null;
      const [headerPart, payloadPart, signaturePart] = parts;
      const header = JSON.parse(decode(headerPart).toString('utf8'));
      if (!object(header) || header.alg !== 'HS256' || header.crit !== undefined ||
          header.b64 !== undefined || (header.typ !== undefined && header.typ !== 'JWT')) return null;
      const expected = createHmac('sha256', accessTokenSecret).update(headerPart + '.' + payloadPart).digest();
      const signature = decode(signaturePart);
      if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
      // Payload используется только после успешной проверки подписи сервиса авторизации.
      const claims = JSON.parse(decode(payloadPart).toString('utf8'));
      if (!object(claims)) return null;
      const now = Date.now() / 1000;
      if (claims.exp !== undefined && (!Number.isFinite(claims.exp) || now >= claims.exp)) return null;
      if (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || now < claims.nbf)) return null;
      const { username } = claims;
      if (typeof username !== 'string' || !username.trim() || username !== username.trim() ||
          username.length > 128 || /[\u0000-\u001f\u007f]/.test(username)) return null;
      let role = restorers.has(username) ? 'restorer' : 'editor';
      // TODO: если сервис авторизации выдаёт роль в JWT, заменить строку выше на:
      // let role = claims.role;
      if (!roles.has(role)) return null;
      return { id: username, name: username, role };
    } catch {
      return null;
    }
  };
}

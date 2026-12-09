import { createHmac, timingSafeEqual } from 'node:crypto';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function decode(part) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error('Invalid JWT encoding');
  const bytes = Buffer.from(part, 'base64url');
  if (bytes.toString('base64url') !== part) throw new Error('Invalid JWT encoding');
  return bytes;
}

export function createIdentityLookup({ accessTokenSecret, verifySignature = true }) {
  if (verifySignature && (typeof accessTokenSecret !== 'string' || Buffer.byteLength(accessTokenSecret) < 32)) {
    throw new Error('Configure ACCESS_TOKEN_SECRET: HS256 requires at least 32 bytes');
  }
  return accessToken => {
    try {
      if (typeof accessToken !== 'string' || accessToken.length > 16384) return null;
      const parts = accessToken.split('.');
      if (parts.length !== 3) return null;
      const [headerPart, payloadPart, signaturePart] = parts;
      const header = JSON.parse(decode(headerPart).toString('utf8'));
      if (!object(header)) return null;
      if (verifySignature) {
        if (header.alg !== 'HS256' || header.crit !== undefined ||
            header.b64 !== undefined || (header.typ !== undefined && header.typ !== 'JWT')) return null;
        const expected = createHmac('sha256', accessTokenSecret).update(headerPart + '.' + payloadPart).digest();
        const signature = decode(signaturePart);
        if (signature.length !== expected.length || !timingSafeEqual(signature, expected)) return null;
      }
      const claims = JSON.parse(decode(payloadPart).toString('utf8'));
      if (!object(claims)) return null;
      const now = Date.now() / 1000;
      if (verifySignature && claims.exp !== undefined && (!Number.isFinite(claims.exp) || now >= claims.exp)) return null;
      if (verifySignature && claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || now < claims.nbf)) return null;
      const { username } = claims;
      if (typeof username !== 'string' || !username.trim() || username !== username.trim() ||
          username.length > 128 || /[\u0000-\u001f\u007f]/.test(username)) return null;
      return { id: username, name: username, role: 'editor',
        ...(!verifySignature || claims.exp === undefined ? {} : { expiresAt: claims.exp * 1000 }) };
    } catch {
      return null;
    }
  };
}

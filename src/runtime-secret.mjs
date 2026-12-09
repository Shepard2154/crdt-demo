import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// Persist the generated signing key across container rebuilds and restarts.
export function runtimeSecret(directory = new URL('../runtime/', import.meta.url)) {
  if (process.env.ACCESS_TOKEN_SECRET) return process.env.ACCESS_TOKEN_SECRET;
  mkdirSync(directory, { recursive: true });
  const path = new URL('access-token-secret', directory);
  try { writeFileSync(path, randomBytes(48).toString('hex'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return readFileSync(path, 'utf8').trim();
}

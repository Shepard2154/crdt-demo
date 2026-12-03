import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cwd = fileURLToPath(new URL('.', import.meta.url));
const destination = join(cwd, 'npm-tarballs');
const lock = JSON.parse(readFileSync(new URL('./package-lock.json', import.meta.url), 'utf8'));
const packages = new Map();
for (const [path, entry] of Object.entries(lock.packages)) {
  if (!path) continue;
  const name = entry.name ?? path.split('node_modules/').at(-1);
  if (!entry.version || !entry.integrity || entry.link) {
    throw new Error('Expected a registry dependency with integrity: ' + path);
  }
  const spec = name + '@' + entry.version;
  if (packages.has(spec) && packages.get(spec).integrity !== entry.integrity) {
    throw new Error('Conflicting lockfile integrity: ' + spec);
  }
  packages.set(spec, { name, version: entry.version, integrity: entry.integrity });
}
if (!packages.size) throw new Error('No dependencies in package-lock.json');
if (!process.env.npm_execpath) throw new Error('Run this script with npm run download');

// Только текущие версии из lock-файла; старые пакеты не сохраняются.
rmSync(destination, { recursive: true, force: true });
rmSync(new URL('./.npm-cache/', import.meta.url), { recursive: true, force: true });
mkdirSync(destination, { recursive: true });
try {
  // npm pack скачивает оригинальные .tgz, не устанавливая пакеты в node_modules.
  const result = spawnSync(process.execPath, [process.env.npm_execpath,
    'pack', ...packages.keys(), ...process.argv.slice(2),
    '--ignore-scripts', '--json', '--cache=./.npm-cache', '--pack-destination=' + destination,
  ], { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr || 'npm pack failed');
  const archives = JSON.parse(result.stdout);
  const verified = new Set();
  for (const archive of archives) {
    const spec = archive.name + '@' + archive.version;
    const expected = packages.get(spec);
    if (!expected || verified.has(spec) || !/^[a-zA-Z0-9_.-]+\.tgz$/.test(archive.filename)) {
      throw new Error('Unexpected npm pack result: ' + spec);
    }
    const bytes = readFileSync(join(destination, archive.filename));
    const matches = expected.integrity.split(/\s+/).some(sri => {
      const separator = sri.indexOf('-');
      const algorithm = sri.slice(0, separator);
      if (!['sha512', 'sha384', 'sha256', 'sha1'].includes(algorithm)) return false;
      return createHash(algorithm).update(bytes).digest('base64') === sri.slice(separator + 1);
    });
    if (!matches) throw new Error('Lockfile integrity mismatch: ' + spec);
    verified.add(spec);
    console.log(archive.filename);
  }
  if (verified.size !== packages.size) throw new Error('Some dependencies were not downloaded');
  console.log(`Downloaded and verified ${verified.size} packages in npm-tarballs/`);
} catch (error) {
  rmSync(destination, { recursive: true, force: true });
  throw error;
}

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const usage = 'node publish-nexus.mjs --dir npm-tarballs --registry http://nexus:8081/repository/npm-hosted/ [--dry-run]';

function parseOptions() {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      registry: { type: 'string' },
      tag: { type: 'string', default: 'offline-import' },
      'dry-run': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) return values;
  if (!values.dir || !values.registry) throw new Error(usage);
  const registry = new URL(values.registry);
  if (!registry.pathname.endsWith('/')) registry.pathname += '/';
  if (!['http:', 'https:'].includes(registry.protocol) ||
      registry.username || registry.password || registry.search || registry.hash ||
      /(^|\.)npmjs\.(org|com)\.?$/i.test(registry.hostname) ||
      !/\/repository\/[^/]+\/$/.test(registry.pathname)) {
    throw new Error('Укажи URL npm-hosted Nexus в формате http(s)://host/repository/name/ без учётных данных');
  }
  return { ...values, registry: registry.href };
}

function npmCommand() {
  if (process.env.npm_execpath && existsSync(process.env.npm_execpath)) {
    return [process.execPath, process.env.npm_execpath];
  }
  if (process.platform !== 'win32') return ['npm'];
  // Официальный Windows-дистрибутив Node.js кладёт npm рядом с node.exe.
  const cli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (!existsSync(cli)) throw new Error('Не найден npm-cli.js рядом с node.exe');
  return [process.execPath, cli];
}

function npm(args) {
  const [command, ...prefix] = npmCommand();
  const result = spawnSync(command, [...prefix, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 120_000,
    // npm исполняется напрямую. Пути и URL с пробелами остаются отдельными аргументами.
    windowsHide: true,
  });
  if (result.error) throw new Error('Не удалось выполнить npm: ' + result.error.code);
  return result;
}

function failureCode(result) {
  try {
    const code = JSON.parse(result.stdout).error?.code;
    if (typeof code === 'string') return code;
  } catch {
    // Некоторые версии npm оставляют код только в stderr.
  }
  return result.stderr.match(/\b(E[A-Z0-9]+)\b/)?.[1] ?? 'exit ' + result.status;
}

function archives(directory, cacheArg) {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && /\.(tgz|tar\.gz)$/i.test(entry.name))
    .map(entry => join(directory, entry.name))
    .sort();
  if (!files.length) throw new Error('В каталоге нет npm-архивов .tgz или .tar.gz');

  // Читаем имя, версию и контрольную сумму через npm без распаковки и запуска скриптов.
  const packages = new Map();
  for (const file of files) {
    const result = npm(['pack', '--dry-run', '--offline', '--json', '--ignore-scripts', file, cacheArg]);
    if (result.status !== 0) throw new Error('Некорректный npm-архив ' + file + ' (' + failureCode(result) + ')');
    const [metadata] = JSON.parse(result.stdout);
    const key = metadata.name + '@' + metadata.version;
    const previous = packages.get(key);
    if (previous && previous.integrity !== metadata.integrity) {
      throw new Error(key + ': в каталоге есть разные архивы одной версии');
    }
    packages.set(key, { ...metadata, key, file });
  }
  return packages.values();
}

function npmRegistryArgs(registry, name, cacheArg) {
  const args = ['--registry=' + registry, '--json', '--fetch-retries=0', '--fetch-timeout=20000', cacheArg];
  // Scoped registry из пользовательского .npmrc должен указывать туда же.
  if (name.startsWith('@')) args.push('--' + name.split('/')[0] + ':registry=' + registry);
  return args;
}

function alreadyPublished(pkg, args) {
  const result = npm(['view', pkg.key, 'dist', '--prefer-online', ...args]);
  if (result.status !== 0) {
    const code = failureCode(result);
    if (code === 'E404') return false;
    throw new Error(pkg.key + ': не удалось проверить Nexus (' + code + ')');
  }
  const dist = JSON.parse(result.stdout);
  if (!dist?.integrity && !dist?.shasum) {
    throw new Error(pkg.key + ': Nexus не вернул контрольную сумму существующего пакета');
  }
  const matches = dist.integrity
    ? dist.integrity.split(/\s+/).includes(pkg.integrity)
    : dist.shasum === pkg.shasum;
  if (!matches) throw new Error(pkg.key + ': в Nexus уже есть другая копия этой версии');
  return true;
}

function main() {
  const options = parseOptions();
  if (options.help) {
    console.log(usage);
    return;
  }
  const cache = mkdtempSync(join(tmpdir(), 'nexus-npm-'));
  try {
    publishPackages(options, '--cache=' + cache);
  } finally {
    rmSync(cache, { recursive: true, force: true });
  }
}

function publishPackages(options, cacheArg) {
  let failures = 0;
  for (const pkg of archives(resolve(options.dir), cacheArg)) {
    if (options['dry-run']) {
      console.log('[план] ' + pkg.key);
      continue;
    }
    const args = npmRegistryArgs(options.registry, pkg.name, cacheArg);
    try {
      if (alreadyPublished(pkg, args)) {
        console.log('[есть] ' + pkg.key);
        continue;
      }
      const result = npm([
        'publish', pkg.file, '--ignore-scripts', '--provenance=false', '--tag=' + options.tag, ...args,
      ]);
      if (result.status !== 0) {
        // Между проверкой и публикацией версию мог загрузить другой процесс.
        const code = failureCode(result);
        if ((code !== 'E409' && code !== 'E403') || !alreadyPublished(pkg, args)) {
          throw new Error(pkg.key + ': npm publish завершился ошибкой ' + code);
        }
      }
      if (!alreadyPublished(pkg, args)) throw new Error(pkg.key + ': публикация не видна в Nexus после загрузки');
      console.log('[загружен] ' + pkg.key);
    } catch (error) {
      failures++;
      console.error('[ошибка] ' + error.message);
    }
  }
  if (failures) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Server } from '@hocuspocus/server';
import { Logger } from '@hocuspocus/extension-logger';
import { Doc, applyUpdate, encodeStateAsUpdate } from 'yjs';

import { connectPostgres, validVersion } from './postgres.mjs';
import { snapshotJSON } from './document-json.mjs';
import { actorFields, createLogger, errorFields } from './logging.mjs';
import { INITIAL_DOCUMENT_URL } from './config.mjs';

import { documentName, validDocumentName as validName } from './document-identity.mjs';
import { startupError } from './startup-error.mjs';
const routes = new Set(['/health', '/api/session', '/api/export', '/api/history', '/api/version', '/api/restore', '/api/deliver']);

export function createServer({ port = 1234, address = '127.0.0.1', dataDir = 'data', stopOnSignals = false, postgres, logger = createLogger() } = {}) {
  if (!postgres) mkdirSync(dataDir, { recursive: true });

  const actor = Object.freeze({ id: 'operator', name: 'Оператор' });

  function documentPath(name) {
    if (!validName(name)) throw new Error('Invalid document name');
    return resolve(dataDir, (/^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name : 'bucket-' + createHash('sha256').update(name).digest('hex')) + '.yjs');
  }

  function readState(path) {
    try {
      return readFileSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  const server = new Server({
    address,
    port,
    quiet: true,
    stopOnSignals,
    extensions: [new Logger({
      log: message => logger.debug('hocuspocus.log', { message }),
      onLoadDocument: false,
      onStoreDocument: false,
      onDisconnect: false,
      onRequest: false,
      onDestroy: false,
      onConfigure: false,
    })],

    async onDestroy() {
      try {
        await postgres?.close();
        logger.info('server.stopped');
      } finally {
        await logger.close();
      }
    },

    async onConnect({ documentName, socketId }) {
      if (!validName(documentName)) throw new Error('Invalid document name');
      logger.info('ws.connected', { document_id: documentName, connection_id: socketId });
      return { actor };
    },

    async beforeSync(event) {
      logger.debug('ws.sync_message', {
        document_id: event.documentName, connection_id: event.connection.socketId,
        ...actorFields(event.context?.actor), ...postgres?.head(event.document),
        sync_type: event.type, payload_bytes: event.payload.byteLength,
      });
      try {
        await postgres?.acceptUpdate(event);
      } catch (error) {
        logger.error('ws.sync_failed', {
          document_id: event.documentName,
          connection_id: event.connection.socketId,
          ...actorFields(event.context?.actor),
          sync_type: event.type,
          ...errorFields(error),
        });
        throw error;
      }
    },

    async onDisconnect({ context, document, documentName, socketId, clientsCount }) {
      logger.info('ws.disconnected', {
        document_id: documentName, connection_id: socketId, clients_count: clientsCount,
        ...actorFields(context?.actor), ...postgres?.head(document),
      });
    },

    async beforeUnloadDocument({ document }) {
      await postgres?.beforeUnload(document);
      logger.debug('document.unloading', { document_id: document.name, ...postgres?.head(document) });
    },

    async onLoadDocument({ document, documentName, context, socketId }) {
      if (postgres) return postgres.load(document, { ...context, socketId });

      const path = documentPath(documentName);
      const saved = readState(path);
      if (saved) applyUpdate(document, saved);
      logger.info('document.file_loaded', {
        document_id: documentName, connection_id: socketId, ...actorFields(context?.actor), empty: !saved,
      });

      // Для демо сохраняем каждую принятую правку до завершения её обработки.
      // Запись во временный файл и rename защищают предыдущий снимок.
      document.on('update', (update, origin) => {
        const temp = path + '.tmp';
        const details = {
          ...actorFields(origin?.connection?.context?.actor),
          document_id: documentName,
          connection_id: origin?.connection?.socketId,
          update_bytes: update.byteLength,
        };
        try {
          writeFileSync(temp, encodeStateAsUpdate(document), { flush: true });
          renameSync(temp, path);
          logger.info('document.file_saved', details);
        } catch (error) {
          logger.error('document.file_save_failed', { ...details, ...errorFields(error) });
          throw error;
        }
      });
    },

    async onRequest({ request, response, instance }) {
      const url = new URL(request.url, 'http://localhost');
      const start = performance.now();
      const requestId = randomUUID();
      const fields = {
        request_id: requestId,
        http_method: request.method,
        http_route: routes.has(url.pathname) ? url.pathname : 'unmatched',
      };

      function send(status, contentType, body) {
        response.writeHead(status, {
          'Content-Type': contentType + '; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Request-ID': requestId,
        });
        response.end(body);
      }

      try {
        if (request.method === 'GET' && url.pathname === '/health') {
          send(200, 'application/json', JSON.stringify({ status: 'ok' }));
        } else if (url.pathname.startsWith('/api/')) {
          const sendJson = (status, data) => send(status, 'application/json', JSON.stringify(data));
          let id = url.searchParams.get('doc') ?? '';
          if (url.searchParams.has('bucket') || url.searchParams.has('key')) {
            try { id = documentName(url.searchParams.get('bucket'), url.searchParams.get('key')); }
            catch { id = ''; }
          }
          Object.assign(fields, actorFields(actor));
          const version = url.searchParams.get('version');
          const head = url.searchParams.get('head');
          const before = url.searchParams.get('before');

          if (validName(id)) fields.document_id = id;
          if (validVersion(version)) fields.requested_version_id = version;
          if (validVersion(head)) fields.expected_version_id = head;
          if (validVersion(before)) fields.before_version_id = before;

          if (!validName(id)) {
            sendJson(400, { error: 'Некорректное имя документа' });
          } else if (request.method === 'GET' && url.pathname === '/api/session') {
            sendJson(200, { document: id });
          } else if (request.method === 'POST' && url.pathname === '/api/export') {
            if (postgres) {
              const { text, json, metadata } = await postgres.export(id);
              Object.assign(fields, metadata);
              sendJson(200, { id, text, json });
            } else {
              const doc = new Doc();
              try {
                const saved = readState(documentPath(id));
                if (saved) applyUpdate(doc, saved);
                sendJson(200, { id, text: doc.getText('body').toString(), json: saved ? snapshotJSON(saved) : {} });
              } finally {
                doc.destroy();
              }
            }
          } else if (!postgres) {
            sendJson(404, { error: 'История доступна в режиме PostgreSQL' });
          } else if (request.method === 'POST' && url.pathname === '/api/deliver') {
            if (!validVersion(version) || !validVersion(head)) sendJson(400, { error: 'Укажите текущую версию' });
            else {
              const delivered = await postgres.verify(id, version, head, actor);
              Object.assign(fields, { version_id: version, revision: delivered.body.revision });
              sendJson(delivered.status, delivered.body);
            }
          } else if (request.method === 'GET' && url.pathname === '/api/history') {
            if (before !== null && !validVersion(before)) sendJson(400, { error: 'Некорректная страница' });
            else {
              const history = await postgres.history(id, before);
              Object.assign(fields, { version_id: history.head, revision: history.headRevision, versions_count: history.versions.length });
              sendJson(200, history);
            }
          } else if (request.method === 'GET' && url.pathname === '/api/version') {
            if (!validVersion(version)) {
              sendJson(400, { error: 'Некорректная версия' });
            } else {
              const snapshot = await postgres.preview(id, version);
              if (!snapshot) sendJson(404, { error: 'Версия не найдена' });
              else {
                Object.assign(fields, { version_id: version, revision: snapshot.revision });
                sendJson(200, { id: version, ...snapshot });
              }
            }
          } else if (request.method === 'POST' && url.pathname === '/api/restore') {
            if (!validVersion(version) || !validVersion(head)) {
              sendJson(400, { error: 'Укажите версию для восстановления и текущую версию' });
            } else {
              const restored = await postgres.restore(instance, id, version, head, { actor, requestId });
              Object.assign(fields, { version_id: restored.body.id, revision: restored.body.revision });
              sendJson(restored.status, restored.body);
            }
          } else {
            sendJson(404, { error: 'Маршрут не найден' });
          }
        } else {
          send(404, 'text/plain', 'Not found');
        }
      } catch (error) {
        Object.assign(fields, errorFields(error));
        send(500, 'application/json', JSON.stringify({ error: 'Операция не выполнена' }));
      } finally {
        fields.http_status = response.statusCode;
        fields.duration_ms = Math.round((performance.now() - start) * 10) / 10;
        const level = fields.http_status >= 500 ? 'error' : fields.http_status >= 400 ? 'warn'
          : url.pathname.startsWith('/api/') ? 'info' : 'debug';
        logger[level]('http.request', fields);
      }

      // Hocuspocus пропускает стандартный HTTP-ответ, если хук отклонён без ошибки.
      throw null;
    },
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let logger;
  let postgres;
  let stage = 'logging configuration';
  try {
    logger = createLogger();
    stage = 'DATABASE_URL: PostgreSQL connection and schema';
    postgres = process.env.DATABASE_URL ? await connectPostgres({
      connectionString: process.env.DATABASE_URL,
      logger,
      versionDebounceMs: Number(process.env.VERSION_DEBOUNCE_MS ?? 30000),
      retentionDays: Number(process.env.DOCUMENT_RETENTION_DAYS ?? 5),
      initialDocumentUrl: INITIAL_DOCUMENT_URL,
      initialDocumentToken: process.env.INITIAL_DOCUMENT_TOKEN,
      initialTimeoutMs: Number(process.env.INITIAL_DOCUMENT_TIMEOUT_MS ?? 15000),
    }) : undefined;
    stage = 'DATA_DIR: local storage (only without DATABASE_URL)';
    const server = createServer({
      postgres,
      logger,
      address: process.env.HOST ?? '127.0.0.1',
      port: Number(process.env.PORT ?? 1234),
      dataDir: process.env.DATA_DIR ?? fileURLToPath(new URL('../data/', import.meta.url)),
      stopOnSignals: true,
    });
    stage = 'HOST/PORT: HTTP and WebSocket listener';
    await server.listen();
    logger.info('server.started', {
      url: 'http://127.0.0.1:' + server.httpServer.address().port,
      storage: postgres ? 'postgresql' : 'file',
    });
  } catch (error) {
    const details = startupError(error, stage);
    if (logger) logger.error('server.startup_failed', details);
    else console.error(JSON.stringify({ level: 'ERROR', event: 'server.startup_failed', ...details }));
    console.error(`Не удалось запустить сервер: ${details.startup_stage}. ${details.error_message}`);
    console.error(`${details.error_hint} Логи: ${details.logs}`);
    try { await postgres?.close(); } finally { await logger?.close(); }
    process.exitCode = 1;
  }
}

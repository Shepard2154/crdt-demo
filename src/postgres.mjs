import { readFileSync } from 'node:fs';
import pg from 'pg';
import { initialDocumentURL, validDocumentName } from './document-identity.mjs';
import * as Y from 'yjs';

import { actorFields, createLogger, errorFields } from './logging.mjs';
import { seedJSON, snapshotJSON, restoreSnapshot } from './document-json.mjs';
import { createIdentityLookup } from './users.mjs';

function versionFields(head) {
  return { version_id: head?.id, revision: head?.revision };
}
export const validVersion = value => /^[1-9][0-9]{0,18}$/.test(value ?? '') &&
  BigInt(value) <= 9223372036854775807n;

export async function connectPostgres({
  connectionString, accessTokenSecret, verifySignature = true, logger = createLogger(),
  versionDebounceMs = 30000, retentionDays = 5, maintenanceMs = 1000,
  initialDocumentUrl, initialDocumentToken, initialTimeoutMs = 15000,

}) {
  if (!Number.isFinite(versionDebounceMs) || versionDebounceMs < 0 ||
      !Number.isFinite(retentionDays) || retentionDays <= 0 || !Number.isFinite(maintenanceMs) || maintenanceMs <= 0) {
    throw new Error('Invalid debounce/retention configuration');
  }
  const identity = createIdentityLookup({ accessTokenSecret, verifySignature });
  const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
  pool.on('error', error => logger.error('db.connection_error', errorFields(error)));
  let guard;
  try {
    // Один Hocuspocus обслуживает этот демонстрационный набор таблиц.
    guard = await pool.connect();
    const { rows } = await guard.query('SELECT pg_try_advisory_lock(172943, 479021) AS locked');
    if (!rows[0].locked) {
      throw Object.assign(new Error('Another versioned demo server is already using this database'), {
        code: 'CRDT_DB_LOCKED',
      });
    }
    await guard.query(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'));
    await guard.query("UPDATE crdt_documents SET expires_at=created_at+$1 * interval '1 day'", [retentionDays]);
    logger.info('db.schema_migrated');
  } catch (error) {
    guard?.release(true);
    await pool.end();
    logger.error('db.startup_failed', errorFields(error));
    throw error;
  }
  logger.info('db.ready');

  let lockLost = false;
  guard.on('error', error => {
    lockLost = true;
    logger.error('db.lock_lost', errorFields(error));
  });
  const queues = new Map();
  const active = new Map();
  let closed = false;
  let maintenance;
  const heads = new WeakMap();

  let sqlQueue = Promise.resolve();
  function query(sql, params) {
    const next = sqlQueue.catch(() => {}).then(() => {
      if (lockLost) throw new Error('PostgreSQL session lock lost');
      return guard.query(sql, params);
    });
    sqlQueue = next;
    return next;
  }

  // Сбой отдельной записи не блокирует следующие задачи в очереди документа.
  function serialize(document, task) {
    const key = document.name;
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(task);
    queues.set(key, next);
    void next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
    return next;
  }

  async function record(document, state, actor, { restoredFrom = null, ...context } = {}) {
    // Очередь одного документа сериализует изменения и увеличивает локальный номер на один.
    const previous = await latest(document.name);
    const fields = {
      document_id: document.name,
      ...actorFields(actor),
      previous_version_id: previous?.id,
      previous_revision: previous?.revision,
      restored_from_version_id: restoredFrom,
      ...context,
    };
    try {
      const { rows } = await query(
        `WITH saved AS (
           INSERT INTO crdt_document_versions (document_name, state, revision, actor_id, actor_role, restored_from, actor_name)
           VALUES ($1, $2, $3::bigint + 1, $4, $5, $6, $7) RETURNING id, revision
         ), updated AS (
           UPDATE crdt_documents SET state=$2, dirty=false, version_due_at=NULL
           WHERE name=$1 AND EXISTS (SELECT 1 FROM saved)
         ) SELECT id,revision FROM saved`,
        [document.name, state, previous?.revision ?? '0', actor?.id, actor?.role, restoredFrom, actor?.name ?? actor?.id],
      );
      heads.set(document, rows[0]);
      logger.info('document.version_saved', { ...fields, ...versionFields(rows[0]), state_bytes: state.byteLength });
      return rows[0];
    } catch (error) {
      logger.error('document.version_save_failed', { ...fields, ...errorFields(error) });
      throw error;
    }
  }

  async function latest(name) {
    const { rows } = await query(
      `SELECT id, revision, state FROM crdt_document_versions
       WHERE document_name = $1 ORDER BY id DESC LIMIT 1`, [name],
    );
    return rows[0];
  }

  function textOf(state) {
    const copy = new Y.Doc();
    try {
      if (state) Y.applyUpdate(copy, state);
      return copy.getText('body').toString();
    } finally {
      copy.destroy();
    }
  }

  async function version(name, id) {
    const { rows } = await query(
      'SELECT state, revision FROM crdt_document_versions WHERE document_name = $1 AND id = $2',
      [name, id],
    );
    return rows[0];
  }

  async function working(name) {
    const { rows } = await query('SELECT *, expires_at <= clock_timestamp() AS expired FROM crdt_documents WHERE name=$1', [name]);
    return rows[0];
  }

  async function flush(document) {
    const row = await working(document.name);
    if (!row?.dirty || row.expired) return;
    return record(document, row.state, { id: row.actor_id, role: row.actor_role, name: row.actor_name });
  }

  async function maintain() {
    const { rows: due } = await query(`SELECT name FROM crdt_documents
      WHERE dirty AND version_due_at <= clock_timestamp() AND expires_at > clock_timestamp()`);
    for (const { name } of due) await serialize(active.get(name) ?? { name }, () => flush(active.get(name) ?? { name }));
    const { rows: expired } = await query(`SELECT name FROM crdt_documents d WHERE expires_at <= clock_timestamp()`);
    for (const { name } of expired) await serialize({ name }, async () => {
      // Три удаления выполняются одним запросом; активные клиенты отключаются до удаления.
      const document = active.get(name);
      document?.connections?.forEach((_entry, connection) => connection.close());
      document?.emit('expired', []);
      const head = await latest(name);
      const row = await working(name);
      await query(`WITH deleted_versions AS (DELETE FROM crdt_document_versions WHERE document_name=$1)
        DELETE FROM crdt_documents WHERE name=$1`, [name]);
      active.delete(name);
      logger.info('document.expired', { document_id: name, ...versionFields(head), actor_id: row?.actor_id, actor_name: row?.actor_name });
    });
  }

  // Один проход обслуживания за раз.
  const timer = setInterval(() => {
    if (closed) return;
    if (!maintenance) maintenance = maintain().catch(error => logger.error('maintenance.failed', errorFields(error)))
      .finally(() => { maintenance = undefined; });

  }, maintenanceMs);
  timer.unref();

  return {
    identity,

    async resolveRole({ documentId, username }) {
      const { rowCount } = await query(
        'SELECT 1 FROM crdt_document_restorers WHERE document_name=$1 AND username=$2',
        [documentId, username],
      );
      return rowCount ? 'restorer' : 'editor';
    },

    // Вызывать только из доверенной серверной логики назначения прав.
    async setDocumentRestorers(documentId, usernames) {
      if (!validDocumentName(documentId) ||
          !Array.isArray(usernames) || usernames.some(name => typeof name !== 'string' ||
            !name.trim() || name !== name.trim() || name.length > 128 || /[\u0000-\u001f\u007f]/.test(name))) {
        throw new Error('Invalid document restorers');
      }
      await serialize({ name: documentId }, () => query(`WITH removed AS (
        DELETE FROM crdt_document_restorers WHERE document_name=$1 AND NOT (username=ANY($2::text[]))
      ) INSERT INTO crdt_document_restorers(document_name,username)
        SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING`, [documentId, [...new Set(usernames)]]));
    },

    async load(document, context) {
      const head = await latest(document.name);
      heads.set(document, head ? { id: head.id, revision: head.revision } : null);
      let row = await working(document.name);
      if (row?.expired) throw Object.assign(new Error('Document expired'), { code: 'DOCUMENT_EXPIRED' });
      if (!row) {
        // Инициализация только на сервере, до первого sync; Hocuspocus объединяет конкурентные загрузки комнаты.
        if (!head && initialDocumentUrl) {
          const url = initialDocumentURL(initialDocumentUrl, document.name);
          const response = await fetch(url, {
            headers: initialDocumentToken ? { Authorization: 'Bearer ' + initialDocumentToken } : {},
            signal: AbortSignal.timeout(initialTimeoutMs),
          });
          if (!response.ok) throw new Error('Initial document request failed');
          seedJSON(document, await response.json());
        } else if (head) Y.applyUpdate(document, head.state);
        await query(`INSERT INTO crdt_documents(name,state,expires_at) VALUES($1,$2,clock_timestamp()+$3 * interval '1 day')
          ON CONFLICT(name) DO NOTHING`, [document.name, Buffer.from(Y.encodeStateAsUpdate(document)), retentionDays]);
        if (!head && initialDocumentUrl) {
          await query(`UPDATE crdt_documents SET dirty=true, version_due_at=clock_timestamp()+$2 * interval '1 millisecond',
            actor_id=$3,actor_role=$4,actor_name=$5 WHERE name=$1`,
            [document.name, versionDebounceMs, context?.actor?.id, context?.actor?.role, context?.actor?.name ?? context?.actor?.id]);
        }
        row = await working(document.name);
      }
      Y.applyUpdate(document, row.state);
      active.set(document.name, document);
      logger.info('document.loaded', {
        document_id: document.name,
        ...actorFields(context?.actor),
        connection_id: context?.socketId,
        ...(context?.requestId ? { request_id: context.requestId } : {}),
        ...versionFields(head),
        empty: !head,
      });
    },

    head(document) {
      return versionFields(heads.get(document));
    },

    async acceptUpdate({ document, connection, context, type, payload }) {
      // SyncStep2 и YjsUpdate несут правки. SyncStep1 несёт вектор состояния.
      if (connection.readOnly || (type !== 1 && type !== 2)) return;
      await serialize(document, async () => {
        // Снимок временной копии отправляем в БД до рассылки правки подписчикам.
        const before = Buffer.from(Y.encodeStateAsUpdate(document));
        const draft = new Y.Doc();
        try {
          Y.applyUpdate(draft, before);
          Y.applyUpdate(draft, payload);
          const after = Buffer.from(Y.encodeStateAsUpdate(draft));
          const fields = {
            connection_id: connection.socketId,
            sync_type: type,
            update_bytes: payload.byteLength,
          };
          if (!before.equals(after)) {
            const actor = context?.actor;
            const saved = await query(`UPDATE crdt_documents SET state=$2, dirty=true,
              version_due_at=coalesce(version_due_at,clock_timestamp()+$3 * interval '1 millisecond'),
              actor_id=$4, actor_role=$5, actor_name=$6
              WHERE name=$1 AND expires_at > clock_timestamp() RETURNING name`,
              [document.name, after, versionDebounceMs, actor?.id, actor?.role, actor?.name ?? actor?.id]);
            if (!saved.rowCount) throw Object.assign(new Error('Document expired'), { code: 'DOCUMENT_EXPIRED' });
            if (versionDebounceMs === 0) await flush(document);
            logger.debug('document.update_saved', { document_id: document.name, ...actorFields(actor), ...versionFields(heads.get(document)), ...fields });
          } else {
            logger.debug('document.update_noop', {
              document_id: document.name, ...actorFields(context?.actor), ...versionFields(heads.get(document)), ...fields,
            });
          }
          // MessageReceiver затем повторно применит тот же update и отправит ACK.
          // Повторное применение Yjs update идемпотентно.
          Y.applyUpdate(document, payload, { source: 'connection', connection });
        } finally {
          draft.destroy();
        }
      });
    },

    async beforeUnload(document) {
      await queues.get(document.name)?.catch(() => {});
      active.delete(document.name);
    },

    async export(name) {
      const row = await working(name);
      if (row?.expired) throw Object.assign(new Error('Document expired'), { code: 'DOCUMENT_EXPIRED' });
      return { text: textOf(row?.state), json: row ? snapshotJSON(row.state) : {}, metadata: versionFields(await latest(name)) };
    },

    async history(name, before) {
      const { rows: [page] } = await query(
        `SELECT
           (SELECT json_build_object('id', id::text, 'revision', revision::text)
            FROM crdt_document_versions
            WHERE document_name = $1 ORDER BY id DESC LIMIT 1) AS head,
           (SELECT coalesce(json_agg(v ORDER BY v.sort_id DESC), '[]'::json)
            FROM (SELECT id::text AS id, id AS sort_id, created_at, revision::text AS revision, actor_id, actor_role,
                         status, actor_name, restored_from::text AS restored_from
                  FROM crdt_document_versions
                  WHERE document_name = $1 AND ($2::bigint IS NULL OR id < $2)
                  ORDER BY id DESC LIMIT 51) v) AS versions`,
        [name, before],
      );
      const versions = page.versions.slice(0, 50).map(({ sort_id, ...item }) => item);
      return {
        head: page.head?.id ?? null, headRevision: page.head?.revision ?? null,
        versions, next: page.versions.length > 50 ? versions.at(-1).id : null,
      };
    },

    async preview(name, id) {
      const row = await version(name, id);
      return row ? { text: textOf(row.state), json: snapshotJSON(row.state), revision: row.revision } : null;
    },

    async restore(instance, name, id, expectedHead, { actor, requestId }) {
      const source = await version(name, id);
      if (!source) return { status: 404, body: { error: 'Версия не найдена' } };
      const value = textOf(source.state);
      const direct = await instance.openDirectConnection(name, { actor, requestId });
      const fields = {
        request_id: requestId, document_id: name, ...actorFields(actor),
        restored_from_version_id: id, restored_from_revision: source.revision,
        expected_version_id: expectedHead,
      };
      try {
        const document = direct.document;
        return await serialize(document, async () => {
          await flush(document);
          const current = await latest(name);
          if (current?.id !== expectedHead) {
            logger.warn('document.restore_conflict', { ...fields, ...versionFields(current) });
            return { status: 409, body: { error: 'Документ изменился. Обновите историю и повторите.' } };
          }

          const draft = new Y.Doc();
          try {
            Y.applyUpdate(draft, Y.encodeStateAsUpdate(document));
            // Исторический снимок нужен для чтения текста. Новая правка строится поверх живой истории.
            const vector = Y.encodeStateVector(draft);
            restoreSnapshot(draft, source.state);
            const update = Y.encodeStateAsUpdate(draft, vector);
            const restored = await record(document, Buffer.from(Y.encodeStateAsUpdate(draft)), actor, {
              restoredFrom: id, request_id: requestId, restored_from_revision: source.revision,
            });
            await direct.transact(active => Y.applyUpdate(active, update));
            logger.info('document.restored', { ...fields, ...versionFields(restored) });
            return { status: 200, body: { ...restored, restoredFrom: id, text: value } };
          } finally {
            draft.destroy();
          }
        });
      } finally {
        await direct.disconnect();
      }
    },

    async verify(name, id, expectedHead, actor) {
      return serialize({ name }, async () => {
        await flush(active.get(name) ?? { name });
        const head = await latest(name);
        if (head?.id !== expectedHead || id !== expectedHead) {
          return { status: 409, body: { error: 'Документ изменился. Обновите историю и повторите.' } };
        }
        const row = await working(name);
        if (!row || row.expired) return { status: 410, body: { error: 'Документ удалён или истёк срок хранения' } };
        await query(`WITH verified AS (
          UPDATE crdt_document_versions SET status='verified', verified_by=coalesce(verified_by,$3), verified_at=coalesce(verified_at,clock_timestamp())
          WHERE document_name=$1 AND id=$2 RETURNING id, revision, verified_by, verified_at
        ) INSERT INTO crdt_verified_documents(version_id,document_name,revision,payload,actor_id,actor_name,verified_at)
          SELECT id,$1,revision,$4::jsonb,verified_by,$5,verified_at FROM verified ON CONFLICT(version_id) DO NOTHING`,
          [name, id, actor.id, JSON.stringify(snapshotJSON(head.state)), actor.name ?? actor.id]);
        logger.info('document.verified', { document_id: name, version_id: id, revision: head.revision, ...actorFields(actor) });
        return { status: 200, body: { id, revision: head.revision, status: 'verified', delivery: 'stored' } };
      });
    },

    async close() {
      closed = true;
      clearInterval(timer);
      await maintenance;
      await Promise.allSettled([...queues.values()]);
      guard.release(true);
      await pool.end();
      logger.info('db.closed');
    },
  };
}

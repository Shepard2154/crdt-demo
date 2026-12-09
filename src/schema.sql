BEGIN;

CREATE TABLE IF NOT EXISTS crdt_document_versions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  document_name text NOT NULL,
  state bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  restored_from bigint,
  UNIQUE (document_name, id),
  FOREIGN KEY (document_name, restored_from)
    REFERENCES crdt_document_versions (document_name, id)
);

-- Обновляем таблицу из предыдущего примера и нумеруем историю каждого документа.
ALTER TABLE crdt_document_versions
  ADD COLUMN IF NOT EXISTS revision bigint,
  ADD COLUMN IF NOT EXISTS actor_id text,
  ADD COLUMN IF NOT EXISTS actor_role text;

WITH numbered AS (
  SELECT id, row_number() OVER (PARTITION BY document_name ORDER BY id) AS revision
  FROM crdt_document_versions
)
UPDATE crdt_document_versions AS v SET revision = numbered.revision
FROM numbered WHERE v.id = numbered.id AND v.revision IS NULL;

ALTER TABLE crdt_document_versions ALTER COLUMN revision SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS crdt_document_versions_revision
  ON crdt_document_versions (document_name, revision);

COMMIT;

ALTER TABLE crdt_document_versions ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'draft';
ALTER TABLE crdt_document_versions ADD COLUMN IF NOT EXISTS verified_by text;
ALTER TABLE crdt_document_versions ADD COLUMN IF NOT EXISTS verified_at timestamptz;

CREATE TABLE IF NOT EXISTS crdt_documents (
  name text PRIMARY KEY,
  state bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  dirty boolean NOT NULL DEFAULT false,
  version_due_at timestamptz,
  actor_id text,
  actor_role text,
  actor_name text
);
ALTER TABLE crdt_document_versions ADD COLUMN IF NOT EXISTS actor_name text;
INSERT INTO crdt_documents(name, state, created_at, expires_at)
SELECT DISTINCT ON (document_name) document_name, state, min(created_at) OVER (PARTITION BY document_name),
  min(created_at) OVER (PARTITION BY document_name) + interval '5 days' FROM crdt_document_versions ORDER BY document_name, id DESC
ON CONFLICT (name) DO NOTHING;

BEGIN;
-- Архив намеренно не имеет FK на временную историю документа.
CREATE TABLE IF NOT EXISTS crdt_verified_documents (
  version_id bigint PRIMARY KEY,
  document_name text NOT NULL,
  revision bigint NOT NULL,
  status text NOT NULL DEFAULT 'verified' CHECK (status = 'verified'),
  payload jsonb NOT NULL,
  actor_id text NOT NULL,
  actor_name text NOT NULL,
  verified_at timestamptz NOT NULL,
  stored_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- Сохраняем данные прежней очереди при обновлении уже установленного сервера.
DO $migration$
BEGIN
  IF to_regclass('crdt_delivery_outbox') IS NOT NULL THEN
    EXECUTE 'INSERT INTO crdt_verified_documents(version_id,document_name,revision,payload,actor_id,actor_name,verified_at)
      SELECT o.version_id,o.document_name,v.revision,o.payload,o.actor_id,o.actor_name,coalesce(v.verified_at,o.created_at)
      FROM crdt_delivery_outbox o JOIN crdt_document_versions v ON v.id=o.version_id
      ON CONFLICT(version_id) DO NOTHING';
    DROP TABLE crdt_delivery_outbox;
  END IF;
END $migration$;
CREATE INDEX IF NOT EXISTS crdt_documents_expiration ON crdt_documents(expires_at);
COMMIT;

-- Назначения принадлежат бизнес-документу, а не временной истории CRDT.
-- Их можно создавать до первой синхронизации и менять во время работы.
CREATE TABLE IF NOT EXISTS crdt_document_restorers (
  document_name text NOT NULL,
  username text NOT NULL CHECK (length(username) BETWEEN 1 AND 128 AND username = btrim(username)),
  PRIMARY KEY (document_name, username)
);

-- Room names now encode bucket and key; preserve existing assignments.
ALTER TABLE crdt_document_restorers DROP CONSTRAINT IF EXISTS crdt_document_restorers_document_name_check;

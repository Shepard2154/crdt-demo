#!/bin/sh
set -eu
# POSTGRES_* only initialize empty volumes. Repair the service role in existing
# clusters before accepting connections, without touching application tables.
if [ -s "$PGDATA/PG_VERSION" ]; then
  if [ -e "$PGDATA/postmaster.pid" ]; then
    echo 'Existing postmaster.pid: refusing offline role repair; check PostgreSQL shutdown.' >&2
    exit 1
  fi
  printf '%s\n' "DO \$\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'crdt_user') THEN CREATE ROLE crdt_user LOGIN SUPERUSER; END IF; END \$\$;" "ALTER ROLE crdt_user WITH LOGIN PASSWORD 'crdt_password';" | gosu postgres postgres --single -D "$PGDATA" postgres
  # Existing clusters may have been initialized with a different default DB.
  gosu postgres pg_ctl -D "$PGDATA" -o "-c listen_addresses='' -c unix_socket_directories=/tmp" -w start
  trap 'gosu postgres pg_ctl -D "$PGDATA" -m fast -w stop' EXIT
  export PGPASSWORD=crdt_password
  if [ "$(psql -h /tmp -U crdt_user -d postgres -Atc "SELECT 1 FROM pg_database WHERE datname='crdt_demo'")" != "1" ]; then
    createdb -h /tmp -U crdt_user -O crdt_user crdt_demo
  fi
  gosu postgres pg_ctl -D "$PGDATA" -m fast -w stop
  trap - EXIT
  unset PGPASSWORD
fi
exec docker-entrypoint.sh "$@"

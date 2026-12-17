#!/bin/bash
# Runs once, on a fresh Postgres data directory, as the superuser created by
# the official image (POSTGRES_USER). Tables created later by the sink inherit
# SELECT for query_reader.
set -euo pipefail

: "${QUERY_READER_PASSWORD:?QUERY_READER_PASSWORD is required}"
: "${AUTHENTICATOR_PASSWORD:?AUTHENTICATOR_PASSWORD is required}"
: "${POSTGRES_USER:?POSTGRES_USER is required}"
: "${POSTGRES_DB:?POSTGRES_DB is required}"

case "${QUERY_READER_PASSWORD}${AUTHENTICATOR_PASSWORD}${POSTGRES_USER}${POSTGRES_DB}" in
  *[!A-Za-z0-9_]*)
    echo "init passwords and database names must be alphanumeric or underscore" >&2
    exit 1
    ;;
esac

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<SQL
CREATE ROLE query_reader NOINHERIT LOGIN PASSWORD '${QUERY_READER_PASSWORD}';
CREATE ROLE authenticator NOINHERIT LOGIN PASSWORD '${AUTHENTICATOR_PASSWORD}';
GRANT query_reader TO authenticator;

GRANT CONNECT ON DATABASE "${POSTGRES_DB}" TO query_reader;
GRANT CONNECT ON DATABASE "${POSTGRES_DB}" TO authenticator;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO query_reader;

ALTER DEFAULT PRIVILEGES FOR ROLE "${POSTGRES_USER}" IN SCHEMA public
  GRANT SELECT ON TABLES TO query_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE "${POSTGRES_USER}" IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO query_reader;
SQL

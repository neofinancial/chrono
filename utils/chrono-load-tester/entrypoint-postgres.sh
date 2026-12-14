#!/bin/sh

set -eu

postgres_data_path="${POSTGRES_DATA_PATH:-/tmp/chrono-load-tester-postgres}"
postgres_port="${POSTGRES_PORT:-5432}"
postgres_log_path="/tmp/chrono-load-tester-postgres.log"
database_name="chrono_load_test"

if [ ! -s "$postgres_data_path/PG_VERSION" ]; then
  initdb --auth=trust --username=postgres --pgdata="$postgres_data_path" >/dev/null
fi

pg_ctl \
  --pgdata="$postgres_data_path" \
  --log="$postgres_log_path" \
  --options="-c listen_addresses=127.0.0.1 -p $postgres_port" \
  --wait \
  start

stop_postgres() {
  pg_ctl --pgdata="$postgres_data_path" --mode=fast --wait stop >/dev/null 2>&1 || true
}

trap stop_postgres EXIT INT TERM

if ! psql --host=127.0.0.1 --port="$postgres_port" --username=postgres --list --tuples-only |
  cut -d '|' -f 1 |
  grep -q "^ *$database_name *$"; then
  createdb --host=127.0.0.1 --port="$postgres_port" --username=postgres "$database_name"
fi

export DATASTORE=postgres
export POSTGRES_URL="postgresql://postgres@127.0.0.1:$postgres_port/$database_name"
node utils/chrono-load-tester/build/main.js "$@"

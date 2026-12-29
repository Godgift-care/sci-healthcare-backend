#!/usr/bin/env bash
#
# Fails when applying the committed migrations to a fresh Postgres database
# does not produce the schema declared in prisma/schema.prisma (#466).
#
# Runs against a throwaway database so the database named by DATABASE_URL is
# never modified. Requires `psql` and a Postgres URL:
#
#   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/app \
#     ./scripts/check-schema-drift.sh
#
# A non-zero exit means the running migration state and the declared schema
# disagree: either a schema change was committed without its migration, or a
# migration changes something the schema does not declare.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATIONS="$ROOT/prisma/migrations"
SCHEMA="$ROOT/prisma/schema.prisma"

if [[ -z "${DATABASE_URL:-}" || ! "$DATABASE_URL" =~ ^postgres(ql)?:// ]]; then
  echo "DATABASE_URL must be a postgresql:// URL to run the schema drift check." >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "psql is required to run the schema drift check." >&2
  exit 1
fi

if ! grep -q 'provider = "postgresql"' "$SCHEMA"; then
  echo "prisma/schema.prisma must target postgresql; run ./scripts/use-postgres.sh first." >&2
  exit 1
fi

mapfile -t migration_dirs < <(find "$MIGRATIONS" -mindepth 1 -maxdepth 1 -type d -print | sort)
if ((${#migration_dirs[@]} == 0)); then
  echo "No migrations found in $MIGRATIONS." >&2
  exit 1
fi

for dir in "${migration_dirs[@]}"; do
  if [[ ! -s "$dir/migration.sql" ]]; then
    echo "Missing or empty migration.sql in $(basename "$dir")" >&2
    exit 1
  fi
done

BASE_URL="${DATABASE_URL%%\?*}"
ADMIN_URL="${BASE_URL%/*}/postgres"
TEST_DB="sci_schema_drift_$$"
TEST_URL="${BASE_URL%/*}/${TEST_DB}"

cleanup() {
  PGPASSWORD="${PGPASSWORD:-}" psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -X \
    -c "DROP DATABASE IF EXISTS \"$TEST_DB\" WITH (FORCE);" >/dev/null 2>&1 || true
}
trap cleanup EXIT

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -X \
  -c "CREATE DATABASE \"$TEST_DB\";" >/dev/null

# Apply every committed migration to an empty database. This is the state
# production reaches after `prisma migrate deploy` on a fresh instance.
DATABASE_URL="$TEST_URL" npx --no-install prisma migrate deploy >/dev/null

# Compare that running state with the declared schema. `--exit-code` makes
# prisma exit 2 when the two disagree; capture the diff so the CI log names
# the missing or extra objects instead of only a status code.
set +e
diff_output="$(
  DATABASE_URL="$TEST_URL" npx --no-install prisma migrate diff \
    --from-url "$TEST_URL" \
    --to-schema-datamodel "$SCHEMA" \
    --exit-code 2>&1
)"
status=$?
set -e

if ((status != 0)); then
  echo "Database schema drift detected: migrations and prisma/schema.prisma disagree." >&2
  if ((status == 2)); then
    echo "Add a migration for the schema change, or restore the schema to match the migrations." >&2
  fi
  if [[ -n "$diff_output" ]]; then
    echo "$diff_output" >&2
  fi
  exit 1
fi

echo "OK: applying ${#migration_dirs[@]} migrations matches prisma/schema.prisma with no drift."

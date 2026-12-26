#!/usr/bin/env bash
#
# Verifies that every Prisma migration has a matching `down.sql` and that
# rolling back restores the previous schema and data (#461).
#
# Runs against a throwaway Postgres database so it never touches the database
# named by DATABASE_URL. Requires `psql` and a Postgres URL:
#
#   DATABASE_URL=postgresql://postgres:postgres@localhost:5432/app \
#     ./scripts/check-migration-rollbacks.sh
#
# The checks are:
#   1. Apply migrations one at a time and snapshot the schema after each.
#   2. Roll back in reverse order, asserting each down.sql restores the exact
#      schema snapshot from before that migration.
#   3. Re-apply all migrations, seed fixture rows, roll back again, and assert
#      the fixture data survives every rollback in tables that still exist.
#   4. Exercise the real `prisma migrate deploy` lifecycle: deploy, roll back
#      each migration while deleting its `_prisma_migrations` row, redeploy,
#      and confirm the result matches prisma/schema.prisma exactly.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MIGRATIONS="$ROOT/prisma/migrations"
SCHEMA="$ROOT/prisma/schema.prisma"

if [[ -z "${DATABASE_URL:-}" || ! "$DATABASE_URL" =~ ^postgres(ql)?:// ]]; then
  echo "DATABASE_URL must be a postgresql:// URL to run migration rollback tests." >&2
  exit 1
fi

if ! command -v psql >/dev/null 2>&1; then
  echo "psql is required to run migration rollback tests." >&2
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

BASE_URL="${DATABASE_URL%%\?*}"
ADMIN_URL="${BASE_URL%/*}/postgres"
TEST_DB="sci_migration_rollback_$$"
TEST_URL="${BASE_URL%/*}/${TEST_DB}"

WORK="$(mktemp -d)"
cleanup() {
  PGPASSWORD="${PGPASSWORD:-}" psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -X \
    -c "DROP DATABASE IF EXISTS \"$TEST_DB\" WITH (FORCE);" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

psql "$ADMIN_URL" -v ON_ERROR_STOP=1 -q -X \
  -c "CREATE DATABASE \"$TEST_DB\";" >/dev/null

sql_file() {
  psql "$TEST_URL" -v ON_ERROR_STOP=1 -q -X -f "$1" >/dev/null
}

sql_exec() {
  psql "$TEST_URL" -v ON_ERROR_STOP=1 -q -X -c "$1" >/dev/null
}

reset_schema() {
  sql_exec 'DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;'
}

fingerprint() {
  psql "$TEST_URL" -v ON_ERROR_STOP=1 -q -X -A -t -c "
    WITH objects AS (
      SELECT 'COLUMN ' || table_name || '.' || column_name || ' ' || data_type
             || ' null=' || is_nullable || ' default=' || coalesce(column_default, '')
             || ' identity=' || coalesce(is_identity, 'NO') || ' generated=' || coalesce(is_generated, 'NEVER') AS line
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name <> '_prisma_migrations'
      UNION ALL
      SELECT 'INDEX ' || indexname || ' ' || indexdef
        FROM pg_indexes
       WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'
      UNION ALL
      SELECT 'CONSTRAINT ' || conrelid::regclass::text || '.' || conname || ' ' || contype::text
             || ' ' || pg_get_constraintdef(oid) || ' valid=' || convalidated::text
        FROM pg_constraint
       WHERE connamespace = 'public'::regnamespace
         AND conrelid::regclass::text <> '_prisma_migrations'
    )
    SELECT line FROM objects ORDER BY line;
  "
}

verify_fixture_rows() {
  psql "$TEST_URL" -v ON_ERROR_STOP=1 -q -X <<'SQL' >/dev/null
DO $$
BEGIN
  IF to_regclass('public."Provider"') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "Provider"
       WHERE "address" = 'migration-fixture-provider'
         AND "name" = 'Migration Fixture Clinic'
         AND "country" = 'KE'
         AND "status" = 'Active'
    ) THEN
      RAISE EXCEPTION 'Provider fixture row changed or disappeared during rollback';
    END IF;
  END IF;

  IF to_regclass('public."Service"') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "Service"
       WHERE "id" = 'migration-fixture-service'
         AND "label" = 'Migration Fixture Service'
         AND "price"::text = '20000000'
    ) THEN
      RAISE EXCEPTION 'Service fixture row changed or disappeared during rollback';
    END IF;
  END IF;

  IF to_regclass('public."Voucher"') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "Voucher"
       WHERE "id" = 'migration-fixture-voucher'
         AND "amount"::text = '10000000'
         AND "settledNet"::text = '9000000'
         AND "settledFee"::text = '1000000'
         AND "status" = 'Settled'
    ) THEN
      RAISE EXCEPTION 'Voucher fixture row changed or disappeared during rollback';
    END IF;
  END IF;

  IF to_regclass('public."Receipt"') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "Receipt"
       WHERE "voucherId" = 'migration-fixture-voucher'
         AND "amount"::text = '10000000'
    ) THEN
      RAISE EXCEPTION 'Receipt fixture row changed or disappeared during rollback';
    END IF;
  END IF;

  IF to_regclass('public."FaucetDrip"') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "FaucetDrip"
       WHERE "id" = 'migration-fixture-drip'
         AND "amount"::text = '10000000'
    ) THEN
      RAISE EXCEPTION 'FaucetDrip fixture row changed or disappeared during rollback';
    END IF;
  END IF;

  IF to_regclass('public."ServicePriceChange"') IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM "ServicePriceChange"
       WHERE "id" = 'migration-fixture-price-change'
         AND "price"::text = '20000000'
    ) THEN
      RAISE EXCEPTION 'ServicePriceChange fixture row changed or disappeared during rollback';
    END IF;
  END IF;
END $$;
SQL
}

# Every migration must ship a non-empty down.sql.
for dir in "${migration_dirs[@]}"; do
  if [[ ! -s "$dir/down.sql" ]]; then
    echo "Missing or empty down.sql in $(basename "$dir")" >&2
    exit 1
  fi
done

echo "1/3 Applying migrations and recording schema snapshots..."
reset_schema
fingerprint > "$WORK/state-0.sql"
count=${#migration_dirs[@]}
for ((i = 0; i < count; i++)); do
  sql_file "${migration_dirs[$i]}/migration.sql"
  fingerprint > "$WORK/state-$((i + 1)).sql"
done

echo "2/3 Rolling back every migration in reverse order..."
for ((i = count - 1; i >= 0; i--)); do
  dir="${migration_dirs[$i]}"
  sql_file "$dir/down.sql"
  fingerprint > "$WORK/after-down.sql"
  expected="$WORK/state-$i.sql"
  if ! cmp -s "$expected" "$WORK/after-down.sql"; then
    echo "Rollback of $(basename "$dir") did not restore the previous schema:" >&2
    diff -u "$expected" "$WORK/after-down.sql" >&2 || true
    exit 1
  fi
done

echo "3/3 Checking fixture data and the prisma migrate deploy lifecycle..."
reset_schema
for dir in "${migration_dirs[@]}"; do
  sql_file "$dir/migration.sql"
done
sql_file "$ROOT/scripts/migration-fixture.sql"

# Roll back all migrations while checking that surviving fixture rows stay intact.
for ((i = count - 1; i >= 0; i--)); do
  dir="${migration_dirs[$i]}"
  sql_file "$dir/down.sql"
  verify_fixture_rows
  fingerprint > "$WORK/after-data-down.sql"
  expected="$WORK/state-$i.sql"
  if ! cmp -s "$expected" "$WORK/after-data-down.sql"; then
    echo "Rollback of $(basename "$dir") with data did not restore the previous schema:" >&2
    diff -u "$expected" "$WORK/after-data-down.sql" >&2 || true
    exit 1
  fi
done

# Real Prisma migration lifecycle: deploy all, then roll back one by one.
reset_schema
DATABASE_URL="$TEST_URL" npx --no-install prisma migrate deploy >/dev/null
sql_file "$ROOT/scripts/migration-fixture.sql"
for ((i = count - 1; i >= 0; i--)); do
  dir="${migration_dirs[$i]}"
  name="$(basename "$dir")"
  sql_file "$dir/down.sql"
  sql_exec "DELETE FROM \"_prisma_migrations\" WHERE \"migration_name\" = '$name';"
  verify_fixture_rows
done

# Redeploy after a full rollback and confirm it matches the Prisma schema.
DATABASE_URL="$TEST_URL" npx --no-install prisma migrate deploy >/dev/null
DATABASE_URL="$TEST_URL" npx --no-install prisma migrate diff \
  --from-url "$TEST_URL" \
  --to-schema-datamodel "$SCHEMA" \
  --exit-code >/dev/null

echo "OK: all $count migrations roll back cleanly and return the database to its previous state."

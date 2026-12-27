# Performance tuning

For operators of a deployed API and indexer. Measure first: the values below are
starting points, not results measured on your hardware.

## 1. Measure

- `GET /metrics` — request and database query durations (see
  [logging.md](logging.md) for the request log fields).
- Slow queries are logged above `DATABASE_SLOW_QUERY_MS` (default `500`).
- [load-test.md](load-test.md) describes how to load the API and compare runs.
  Change one setting at a time and re-run it.

## 2. Connection pool

`DATABASE_POOL_SIZE` is applied as Prisma's `connection_limit` on Postgres URLs
and ignored on SQLite. Unset, Prisma uses `num_cpus * 2 + 1`.

| Deployment                                    | Starting value per process |
| --------------------------------------------- | -------------------------- |
| Small or free-tier Postgres, one process      | `5`                        |
| Dedicated database, API and indexer together  | `10`                       |
| Several API replicas                          | divide the budget          |

Keep `processes × pool size` below the server's `max_connections`, leaving room
for migrations, backups and an interactive session. Requests that wait for a
connection while the database CPU is idle suggest a pool that is too small; a
saturated database is not helped by a larger one.

## 3. Statement timeout

Set it on the database role, which Postgres enforces for every connection that
role opens:

```sql
ALTER ROLE your_app_role SET statement_timeout = '10s';
```

`DATABASE_STATEMENT_TIMEOUT_MS` adds a `statement_timeout` parameter to the
connection URL. That parameter is not among the ones Prisma documents, so do not
rely on it without confirming that a long query is actually cancelled.

Migrations and backfills can legitimately run longer, so run them as a different
role or raise the limit for that session.

## 4. Indexes

The indexes the routes need are declared in `prisma/schema.prisma`. Postgres
maintains them; check on them monthly and after a large backfill.

```sql
-- Refresh planner statistics after a bulk load.
ANALYZE;

-- Tables that autovacuum is falling behind on.
SELECT relname, n_dead_tup, n_live_tup, last_autovacuum
FROM pg_stat_user_tables ORDER BY n_dead_tup DESC LIMIT 10;

-- Indexes never scanned since statistics were last reset.
SELECT relname, indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid))
FROM pg_stat_user_indexes WHERE idx_scan = 0 ORDER BY pg_relation_size(indexrelid) DESC;

-- Rebuild a bloated index without blocking writes.
REINDEX INDEX CONCURRENTLY "your_index_name";
```

Do not drop an index on `idx_scan = 0` alone: it may serve a rare route, or a
uniqueness constraint.

Set `EVENT_RETENTION_DAYS` to bound the event log (only events of settled or
refunded vouchers, and events with no voucher, are pruned). `RETENTION_DAYS`
(default `30`) does the same for delivered webhooks and resolved failed events.

## 5. Caches

| Cache                  | Control                                                        | Starting value |
| ---------------------- | -------------------------------------------------------------- | -------------- |
| HTTP responses         | Fixed: `public, max-age=5, stale-while-revalidate=30` + ETag   | not tunable    |
| Aggregate memos        | Fixed: recomputed when the indexer cursor moves                | not tunable    |
| Provider metadata      | `PROVIDER_METADATA_TTL_MS`                                     | `86400000`     |

A CDN or reverse proxy that honours `Cache-Control` absorbs repeated reads. It
must also honour `Vary`, because list routes can answer in more than one
representation.

## 6. Indexer and rate limits

- `INDEXER_PAGE_SIZE` (default `200`, maximum `1000`): larger catches up faster
  and holds longer transactions.
- `INDEXER_POLL_MS` (default `5000`): polling faster than ledgers close gains
  little.
- `RATE_LIMIT_KEYED_MAX` (default `1200` per minute): raise it only with
  database headroom.

## 7. When to add a replica

First exhaust the steps above and HTTP caching. The application takes a single
`DATABASE_URL` and does not split reads from writes, so a read replica only helps
if you run separate API processes pointed at it while the indexer stays on the
primary. Replication lag then shows up as stale responses, so monitor it, and
try this on a staging deployment before production.

## Checklist

1. Record a baseline load test.
2. Set the pool size from the table and confirm the connection budget.
3. Set the role's statement timeout.
4. Run `ANALYZE` and review the two index queries.
5. Re-run the load test and keep only changes that improved it.

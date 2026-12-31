# Runbook

## Backing up and restoring the database

The database is a projection of the chain, never a source of truth: every
row can be rebuilt by replaying ledger events (see `prisma/schema.prisma`
and the full-reindex procedure under "Indexer falls outside the RPC
retention window" below). A backup therefore buys *time*, not data
survival — it saves a slow re-index, and beyond the RPC retention window
(~7 days on testnet) it is the only way back to a complete read model
without waiting for the chain to catch up.

It also contains no patient records: the most sensitive column is
`beneficiaryRef`, an opaque 32-byte commitment that is already public on
chain (`docs/privacy.md`). Backups still deserve the same care as the
database itself, because they make bulk correlation of that public data
easier than the rate-limited API does. Keep them private and rotate them.

### Production (Render Postgres)

**Automatic backups.** Render's managed Postgres (`sci-healthcare-db` in
`render.yaml`) takes daily backups; the actual retention for the current
plan is listed under the database's **Backups** tab in the dashboard.
Restoring from one creates a *new* database instance (a fork), so plan a
service restart after the swap; the running web service picks up the new
connection string because `DATABASE_URL` comes from the database via
`render.yaml`.

**A second copy off Render (`pg_dump` on a cron).** A custom-format dump
is compressed, portable, and restorable into any Postgres. On any machine
that can reach the internal connection string (the Render shell on the
service works), install a nightly job:

```cron
# /etc/cron.d/sci-db-backup — 03:15 UTC nightly, keep 14 days
15 3 * * * backup /usr/bin/pg_dump --format=custom --no-owner \
  --dbname="$DATABASE_URL" "/backups/sci-$(date +\%F).dump" \
  && /usr/bin/find /backups -name 'sci-*.dump' -mtime +14 -delete
```

Run it with `PGSSLMODE=require` (Render's connection string already
requires TLS) and verify at least one restore per quarter — a backup
nobody has restored is a rumour.

**Restore from a dump** into a fresh database:

1. Enable maintenance mode by setting `MAINTENANCE_MODE=true` in the service's
   environment. During restore and indexer catch-up, every data route answers
   `503 maintenance_mode` with a `Retry-After: 30` header so clients and frontends
   show the waking-up/maintenance state and wait rather than see a half-restored
   read model. Liveness probe `/health` stays `200 ok` so Render and health
   monitors keep the container alive.
2. Create an empty Postgres database (Render dashboard, or a scratch
   instance — never overwrite the live one in place).
3. `pg_restore --no-owner -d "$NEW_DATABASE_URL" /backups/sci-YYYY-MM-DD.dump`
4. Point `DATABASE_URL` at it and restart the service. `npm run db:migrate`
   runs on boot (`render.yaml` startCommand), so an older dump is
   migrated up to the current schema before the indexer resumes.
5. The indexer resumes from the `IndexerState.lastLedger` cursor inside
   the restored data. If that cursor is older than the RPC retention
   window, the service goes degraded on `/ready` — follow "Indexer falls
   outside the RPC retention window" below.
6. Once the indexer has caught up and `/ready` reports healthy, clear
   `MAINTENANCE_MODE` (or set it to `false`) to resume normal serving.

### Local development (SQLite)

The default datasource is a SQLite file (`prisma/schema.prisma`). Back it
up with the `sqlite3` online-backup command while nothing is writing, or
with a plain file copy when the server is stopped:

```bash
sqlite3 prisma/dev.db ".backup /backups/dev-$(date +%F).db"
# or, with the dev server stopped:
cp prisma/dev.db /backups/dev-$(date +%F).db
```

Restore is the copy in the other direction. Delete the file first so a
stale `-wal`/`-journal` file cannot shadow it, then start the server.

### Restore drill — results

- **2026-10-18, local SQLite (tested).** Created a scratch database with
  `npx prisma db push`, seeded one provider, one voucher and an indexer
  cursor of ledger 12345, took a cold file copy of the closed database,
  deleted the original, restored the copy and reopened it. Result:
  `PRAGMA integrity_check` → `ok`, provider count 1, voucher count 1,
  cursor 12345 — the read model came back byte-for-byte. The Postgres
  procedures above follow Render's documented managed-DB behaviour but
  were not executed against the live instance from the dev machine (no
  local Postgres toolchain); a maintained drill of the `pg_restore` path
  against a scratch Render fork is tracked by this runbook's own
  "verify at least one restore per quarter" rule.

### Full reindex (no backup, or a backup you do not trust)

Because the chain is the source of truth, a lost database is recoverable
without any backup at all, as long as the events are still within RPC
retention:

1. Create an empty database (`prisma migrate deploy` for the schema).
2. Set `INDEXER_START_LEDGER` to the oldest deployment ledger — the
   `fromLedger` of the earliest row in the `Deployment` table, or the
   deploy ledger recorded in `render.yaml` / the README when the table is
   empty.
3. Start the indexer. It replays every event from that ledger forward;
   handlers are idempotent, so replaying is safe even if some rows
   survived.
4. When the cursor reaches the chain tip, spot-check the rebuild against
   the chain with `npm run indexer:reconcile` (report only; exit 2 means
   drift — see "The database disagrees with the chain" below).

For an *existing* database that fell outside retention rather than being
lost, see "Indexer falls outside the RPC retention window" below.

## Indexer falls outside the RPC retention window

Soroban RPC retains roughly seven days of ledgers on testnet. If the
indexer is offline longer than that, its cursor points at a ledger the
RPC no longer has. The indexer detects this on the next cycle, marks
itself **degraded** (`gap = true` in `IndexerState`), and `/ready`
returns **503** with the gap details.

### Symptoms

- `/ready` returns 503 with `checks.indexer = "gap"`.
- The `checks.gap` object shows `cursorLedger` (where the indexer was)
  and `oldestAvailable` (the oldest ledger the RPC still has).

### Automatic backfill

The indexer queues a `BackfillJob` row for the missing ledger range even
when no manual action is taken. If `INDEXER_ARCHIVE_RPC_URL` is set to an
archive RPC that still serves those ledgers, the lease holder drains the job
automatically after a poll, applies the events idempotently, advances the
cursor to the end of the range, and clears the gap once the cursor reaches
the oldest ledger the live RPC serves. A failed attempt stays `pending` for
the next cycle and becomes `failed` after five attempts; inspect the
`BackfillJob` row's `lastError` and the log line "backfill job failed".
Without an archive RPC the job remains `pending` and the manual options
below still apply.

### Recovery options

#### Option A — Restore a database snapshot

If you have a database backup taken while the indexer was still within
the retention window, restore it using your database provider's procedure.
The repository also creates a nightly read-model artifact when the
`DATABASE_URL` secret is configured:

1. Find a successful **Nightly read-model snapshot** run and download its
   `read-model-snapshot` artifact. For example:
   ```sh
   gh run download <run-id> --repo Godgift-care/sci-healthcare-backend \
     --name read-model-snapshot --dir ./snapshot-restore
   ```
2. Prepare an **empty** database with the current schema. Snapshot import
   refuses to overwrite any existing rows.
3. Generate the Prisma client for the database provider, then import the
   artifact (replace the database URL with the target database):
   ```sh
   ./scripts/use-postgres.sh
   npx prisma generate
   DATABASE_URL='postgresql://…' npm run snapshot:import -- \
     --file ./snapshot-restore/sci-healthcare-snapshot.json.gz
   ```
   For SQLite, leave the schema on its default provider and use a `file:`
   `DATABASE_URL`.
4. Restart the indexer. It resumes from the cursor included in the artifact.

Artifacts are retained for 30 days. A fork or repository without the
`DATABASE_URL` secret skips the workflow with a notice and produces no
artifact.

#### Option B — Accept the gap and resume

If no snapshot is available and you can tolerate missing events in the
gap:

1. Update the cursor to the oldest available ledger:
   ```sql
   UPDATE IndexerState
   SET lastLedger = <oldestAvailable from /ready>,
       gap = false,
       gapOldestLedger = NULL,
       gapCursorLedger = NULL
   WHERE id = 1;
   ```
2. Restart the indexer. It picks up from the new cursor.

Without database access (for example Render's free plan, which has no
shell), set `INDEXER_ACCEPT_RETENTION_GAP=true` and redeploy instead. On the
next poll the indexer moves its cursor to the oldest ledger the RPC serves,
clears the gap and logs the skipped range (`accepted RPC retention gap`).
It has no effect while `INDEXER_ARCHIVE_RPC_URL` is set, since the archive
can fill the range.
3. Events between the old cursor and the new one are permanently lost.

#### Option C — Full reindex

If the deploy ledger is within the retention window:

1. Delete the database.
2. Set `INDEXER_START_LEDGER` to the deploy ledger.
3. Start the service. The indexer rebuilds the read model from scratch.

## The RPC is failing

The indexer backs off exponentially after a failed cycle (doubling from
`INDEXER_POLL_MS` up to `INDEXER_BACKOFF_MAX_MS`, with jitter) and logs
the failure once per streak, not once per attempt. An outage therefore
looks like one `indexer poll failed` error followed by silence, then
`indexer recovered` with the number of attempts it took.

### Symptoms

- One `indexer poll failed` in the log, and `indexer_seconds_since_success`
  climbing in `/metrics`.
- `/ready` eventually reports `indexer: "lagging"` once the cursor trails
  by more than `READY_MAX_LAG_LEDGERS`.

### What to do

1. Check which endpoint is in use: `checks.rpcUrl` on `/ready`, or
   `rpcUrls` on `/version` for the whole configured list.
2. If only one endpoint is configured, add a second to
   `SOROBAN_RPC_URLS` (comma-separated) and restart. After
   `SOROBAN_RPC_MAX_FAILURES` consecutive failures the backend moves to
   the next endpoint and logs
   `soroban rpc endpoint failing; switching to the next one`.
3. The backoff resets itself on the first cycle that works. Nothing has
   to be cleared by hand, and no events are skipped: the cursor only ever
   advances after a batch commits.
4. An endpoint that is *behind* rather than down is the subtler case,
   because it answers correctly and simply has less: a paged read handed
   over mid-range can land on a replica that has not indexed the ledgers
   the previous page already returned. The pager then holds those events
   back for a cycle whose cursor actually covers them and polls again
   immediately instead of sleeping, so the symptom is extra polls and a
   lag gauge that will not come down — never a webhook that fires twice.
   `soroban rpc endpoint failing; switching to the next one` alongside a
   cursor that keeps falling short of `latestLedger` on one endpoint says
   which replica is behind; drop it from `SOROBAN_RPC_URLS` if it stays
   there (verified by `src/__tests__/rpc-failover-chaos.test.ts`, #307).

If the outage outlasts the RPC retention window, this becomes the
retention-gap procedure above.

## The database disagrees with the chain

A missed or mis-decoded event leaves the read model quietly wrong, and
the poll loop will never notice because it only moves forwards.

```bash
npm run indexer:reconcile              # report only; exits 2 if drift is open
npm run indexer:reconcile -- --sample 200   # deeper spot-check of settled rows
npm run indexer:reconcile -- --fix     # rewrite differing rows from chain state
```

Every non-terminal voucher is compared against `get_voucher`, plus a
rolling sample of terminal ones (least recently updated first, so repeated
runs cover the history). Differences are written to `ReconcileMismatch`
and surfaced on `/ready` as `checks.reconcileMismatches`; the row is
deleted as soon as a run sees the voucher agree.

The same vouchers are read a second time, through `get_voucher_options`,
for the terms a funder chose when it funded them (#319). No event
announces those, so a report-only run can only compare them: the columns
stay null until a run with `--fix` writes them.

### Symptoms

- `/ready` reports `reconcile: "drift"` with a non-zero
  `reconcileMismatches` (still HTTP 200 — drift does not stop the API
  serving).
- `reconcile: voucher disagrees with chain` in the log, with the
  differing fields.

### What to do

1. Read the `fields` column of the mismatch row: it is a JSON array of
   `{ field, db, chain }`.
2. If the same field is wrong across many vouchers, it is a decoder bug —
   fix `src/stellar/events.ts` and `TOPIC_FIELDS` first, then replay the
   affected range with `npm run indexer:backfill -- --from <ledger>`.
3. For a handful of rows, `--fix` rewrites them from chain state. It only
   ever writes the chain's values into the database; this service cannot
   change the chain.
4. `kind: "missing_on_chain"` means the database has a voucher the
   contract has never heard of. `--fix` deliberately leaves those alone:
   it points at a wrong `VOUCHER_CONTRACT_ID` or a database restored from
   another network, which deleting rows would only hide.

## Switching to a new contract deployment

Redeploying the contracts means three facts have to change together: which
contract id is *current* for each role, which ids keep being indexed as
history, and which ledger the new contracts appeared at. Changed in the
wrong order, one of two things goes wrong:

- **History is lost.** The indexer only fetches events for the ids it knows
  (`INDEXED_CONTRACTS` in `src/env.ts`: the current ids, the optional
  faucet, and every `DEPLOYMENTS` entry). An old contract removed from the
  configuration before it is recorded in `DEPLOYMENTS` is simply no longer
  polled — every event it emits from that moment is invisible and vouchers
  in flight on it freeze mid-lifecycle. The mirror image bites too: events
  the *new* contracts emit before their ids are configured are never fetched
  afterwards, because the cursor has already moved past the ledger they
  landed in. The backfill in step 5 is what repairs both directions.
- **Rows point at the wrong deployment.** `Voucher.deploymentId`,
  `Receipt.deploymentId` and `Provider.deploymentId` are resolved by looking
  the event's contract id up in the `Deployment` table at projection time.
  Boot only *adds* rows: `initializeDeployments()` upserts with `update: {}`,
  so a row projected while the `Deployment` row was missing keeps
  `deploymentId = NULL` for good, and a `toLedger` edited in `DEPLOYMENTS`
  after the row exists is never rewritten either.

### The variables involved

| Variable | Role in a switch |
| --- | --- |
| `REGISTRY_CONTRACT_ID`, `VOUCHER_CONTRACT_ID`, `RECEIPT_CONTRACT_ID` | The current contract of each role. Required, 56 characters each |
| `USDC_CONTRACT_ID`, `FAUCET_CONTRACT_ID` | Optional companions; change them only if the redeploy moved them |
| `SPONSOR_CONTRACT_ID` | Optional (the matching-funding desk). Unset means `GET /sponsors*` answer empty and the voucher routes report `null` matches — that is a valid state, not a failure. When a redeploy moves it, the new id goes here and a `{"type":"sponsor",...}` entry goes in `DEPLOYMENTS`; matches created before the start ledger stay unresolvable, because `match_settled` and `match_refunded` name only the matched voucher and cannot supply the original id a create would need |
| `DEPLOYMENTS` | One-line JSON array of every deployment that must stay indexed, oldest first: `[{"type":"voucher","contractId":"C...","fromLedger":5063070,"toLedger":6123456}]`. Omitting `toLedger` means still active. List **both** generations — the old contracts *and* the new ones with `fromLedger` = `L` — because a contract that appears only in the current id variables gets a `fromLedger = 0` row, and 0 is the value a full reindex would read back |
| `INDEXER_START_LEDGER` | Read **only** when the database has no `IndexerState` row — a fresh database. On an existing database the cursor wins and this value changes nothing |

`render.yaml` carries the three current ids. `DEPLOYMENTS` is not in the
blueprint, so add it as an environment variable on the service (Render
dashboard → Environment) or extend `render.yaml` alongside the contract ids.

### Keeping `deployments/testnet.env` in step (#230)

Contract ids are copied by hand from `Godgift-care/sci-healthcare-contracts`
into `render.yaml`, so a stale id can silently point the indexer at a dead
contract. `deployments/testnet.env` is a checked-in copy of the contracts
repository's published `deployments/testnet.env`, and
`src/__tests__/render-testnet-env.test.ts` fails when any contract id in
`render.yaml` differs from it (or is missing/blank).

Refresh the copy after a contracts deployment with one command:

```bash
curl -fsSL https://raw.githubusercontent.com/Godgift-care/sci-healthcare-contracts/main/deployments/testnet.env -o deployments/testnet.env
```

Then update the contract ids in `render.yaml` as part of the switch below.
Run the drift test before opening the pull request:

```bash
npx vitest run src/__tests__/render-testnet-env.test.ts
```

### Procedure

**0. Gather the facts first.**

- Old and new ids for each role that changed.
- `L`: the ledger the new contracts were deployed at (deploy tooling output,
  or `https://stellar.expert/explorer/testnet/contract/<id>` — events start
  at `L`, not at the moment you finish reconfiguring).
- The old contracts' `fromLedger` (the deploy ledger recorded in
  `render.yaml` / `INDEXER_START_LEDGER`, or the oldest `Deployment` row) and
  the last ledger at which they emitted an event — that becomes their
  `toLedger`.
- A database backup (see "Backing up and restoring the database" above).
  The switch edits configuration, not data, but rollback from a copy is
  faster than a replay.

**1. Dry run on a scratch database.** Never rehearse against the live
database. Against a throwaway one:

```bash
# Throwaway SQLite file; SQLite paths resolve relative to prisma/
export DATABASE_URL="file:./switch-dryrun.db"
npx prisma db push --skip-generate

# The switch, rehearsed: DEPLOYMENTS first (old ids stay indexed)...
export DEPLOYMENTS='[{"type":"registry","contractId":"<old registry>","fromLedger":<old L>,"toLedger":<L-1>},{"type":"voucher","contractId":"<old voucher>","fromLedger":<old L>,"toLedger":<L-1>},{"type":"receipt","contractId":"<old receipt>","fromLedger":<old L>,"toLedger":<L-1>},{"type":"registry","contractId":"<new registry>","fromLedger":<L>},{"type":"voucher","contractId":"<new voucher>","fromLedger":<L>},{"type":"receipt","contractId":"<new receipt>","fromLedger":<L>}]'
# ...then the new current ids, plus the rest of your .env
export REGISTRY_CONTRACT_ID=<new registry>
export VOUCHER_CONTRACT_ID=<new voucher>
export RECEIPT_CONTRACT_ID=<new receipt>

npm run dev   # boot logs: deployment tracking initialized {"count":6}
```

Then check what the boot wrote — `sqlite3 prisma/switch-dryrun.db '...'`
locally, `psql` against the production database later — with the same query
shape you will use in production:

```sql
SELECT "fromLedger", "toLedger", "type", "contractId" FROM "Deployment" ORDER BY "id";
-- expect 6 rows: 3 old (fromLedger <old L>, toLedger <L-1>) +
-- 3 new (fromLedger <L>, toLedger NULL)
SELECT "deploymentId", COUNT(*) FROM "Voucher" GROUP BY "deploymentId";
-- no NULL deploymentId on rows written after the boot
```

Restart the scratch service once more with the same environment and re-run
the first query: the counts and values must not change (boot never
overwrites an existing row).

**2. Record the old deployment first — on the live service.** Add the old
ids to `DEPLOYMENTS` (with their `fromLedger` and `toLedger`) and the new
ids with `fromLedger` = `L`, while the current id variables still point at
the old contracts. From this point on the old ids are in
`INDEXED_CONTRACTS`, so nothing they emit is dropped whenever the switch
happens.

On a database that has already booted before, the old `Deployment` rows
likely already exist — created by an earlier boot with `fromLedger = 0` and
`toLedger = NULL` — and boot never rewrites them (`update: {}`), so the
`DEPLOYMENTS` values for those rows take effect only through SQL:

```sql
UPDATE "Deployment"
SET "fromLedger" = <old L>, "toLedger" = <L-1>
WHERE "contractId" IN ('<old registry>', '<old voucher>', '<old receipt>');
```

**3. Switch the current ids.** Set `REGISTRY_CONTRACT_ID`,
`VOUCHER_CONTRACT_ID` (and `RECEIPT_CONTRACT_ID`) to the new ids in
`render.yaml` and/or the service environment, plus `USDC_CONTRACT_ID` /
`FAUCET_CONTRACT_ID` if they moved. Leave the `DEPLOYMENTS` entry from
step 2 in place, and do not touch `INDEXER_START_LEDGER`: it only seeds an
empty database, and on this one the `IndexerState` cursor is what resumes
indexing.

**4. Deploy and let the service restart.** Render picks up changed env vars
by redeploying; the start command runs `npm run db:migrate` first. Confirm
in the logs:

```
deployment tracking initialized {"count":6}
indexer initialised {"from":<cursor>}
```

This restart is what creates the `Deployment` rows for the new contracts.
**Steps 5 and everything after must run after it** — a projection written
before those rows exist keeps `deploymentId = NULL` permanently.

**5. Backfill the events the switch itself missed.** Events for the new
contracts emitted between their deploy ledger `L` and the moment the new
configuration started serving are not picked up by the live cursor, which
is already past them:

```bash
npm run indexer:backfill -- --from <L>
```

The backfill replays the range for every configured contract id, is
idempotent, and never moves the cursor. It refuses to start if `<L>` is
older than the RPC's oldest available ledger — the RPC only retains roughly
seven days — in which case the only sources for that range are a database
snapshot or waiting it out. Do the same for the old contracts if they
emitted anything between the last indexed ledger and their `toLedger`
(same command, `--from <their last indexed ledger>`); replaying a range
that was already indexed is harmless.

**6. Verify.**

```bash
curl -s "$API/version" | jq .contracts          # the new ids
curl -s "$API/ready"   | jq .checks             # contracts = new ids, indexer = ok, 200
npm run indexer:reconcile                        # exits non-zero while drift is open
```

Plus, against the database:

```sql
SELECT "contractId", "type", "toLedger" FROM "Deployment" WHERE "toLedger" IS NULL;
-- exactly one active contract per role
SELECT "deploymentId", COUNT(*) FROM "Voucher" GROUP BY "deploymentId";
-- NULL only on rows that predate the switch
SELECT MAX("ledger") FROM "ContractEvent" WHERE "contractId" = '<old voucher>';
-- advancing: old contracts are still being indexed
```

And through the API: one known in-flight voucher from the old deployment
(`GET /vouchers/:id`, then `GET /vouchers/:id/events`) still resolves, and
the first voucher minted on the new contracts appears with the new
`deploymentId`.

**7. Fix-ups and rollback.** Corrections to `fromLedger` / `toLedger` go
through SQL (step 2) — editing `DEPLOYMENTS` afterwards has no effect on an
existing row. To roll back, point the three id variables at the old
contracts again and redeploy. The `DEPLOYMENTS` entry can stay: it keeps
them indexed and is harmless while they are also the current ids (the id
sets are de-duplicated).

### Dry run — results

Executed on 2026-10-22 against a throwaway SQLite database
(`file:./switch-dryrun.db`), following steps 1–4 with placeholder ids for
the new contracts. `Indexer.start()`'s `initializeDeployments()` code path
(the exact upserts, driven directly so the scratch run needs no RPC) was
used instead of `npm run dev`; everything else is the published procedure.

- Booting with the switched configuration wrote six `Deployment` rows:
  three old (`fromLedger 5063070`, `toLedger 6123456`) and three new
  (`fromLedger 6123457`, `toLedger NULL`), and `INDEXED_CONTRACTS`
  contained all six ids — the old contracts stayed polled after the switch.
- In the pre-switch state (current ids only, no `DEPLOYMENTS`) the new
  contract id was **absent** from `INDEXED_CONTRACTS`: the concrete form of
  "events emitted before the id is configured are never fetched".
- A voucher projected after the switch boot resolved `deploymentId` to the
  new deployment row; one projected *before* it (unknown contract) kept
  `deploymentId = NULL` across every later boot — the ordering constraint
  behind step 4.
- A second boot with the same environment changed nothing: still six rows,
  every voucher's `deploymentId` unchanged (idempotent upserts).
- Editing `toLedger` in `DEPLOYMENTS` between boots changed the configured
  value but not the stored row, and rows created before the entry existed
  kept `fromLedger = 0` — why steps 2 and 7 correct existing rows in SQL.

The backfill guard and the `/version` / `/ready` checks were verified
against the code (`npm run indexer:backfill` refuses a `--from` older than
the RPC's oldest ledger). The switch itself was **not** performed against a
live database: this run used a throwaway file.
## A monitored contract was upgraded

Soroban contracts upgrade in place: the contract id stays and the code changes,
so nothing in the indexer's configuration moves. What it notices is the new
code's events (#483). When an event name with no handler arrives, the event is
held in `UnhandledEvent` (raw XDR, re-decodable) and a `ContractUpgrade` row is
opened; a contract that announces its upgrade with `upgraded`,
`contract_upgraded` or `executable_update` opens one too, with the new wasm
hash when the event carries it. Nothing is dead-lettered and the cursor keeps
moving.

### Symptoms

- `indexer_contract_upgrades_pending` above zero.
- Indexer log: `unknown event held for replay: contract upgrade suspected`
  (once per name per process) or `contract upgrade detected`, and on every
  start while unresolved, `contract upgrades pending`.

### What to do

1. See what changed:
   `SELECT "contract", "kind", "eventName", "wasmHash", "ledger", "txHash" FROM "ContractUpgrade" WHERE "status" = 'pending' ORDER BY "ledger";`
2. If the new events matter to the read model, ship a build that handles them:
   add the topic names to `TOPIC_FIELDS`, a handler and its `case` in
   `project`, the name to `PROJECTED_EVENTS`, and any new table or column as a
   Prisma migration.
3. Deploy. The migration runs on the first poll of the new process: every
   held event for a name the build now handles is replayed, oldest first,
   through its handler; the upgrade is marked `migrated` and the gauge drops.
   An announced upgrade closes once no new event type from that contract is
   pending.
4. If a held event will not project, the migration stops at it (later events
   may depend on it), logs `contract upgrade migration stopped`, and retries
   on the next start. Fix the handler and redeploy.

If the new events are deliberately not projected, add their names to
`IGNORED_EVENTS` instead and mark the rows migrated by hand.

## Webhook deliveries are stuck

Webhooks are optional (`WEBHOOK_URLS`), and the outbox is separate from the
indexer on purpose: a slow clinic endpoint must never stall the cursor. The
cost is that a broken delivery path does not fail anything else — the
indexer keeps indexing and the API keeps serving while clinics stop being
told about voucher events. `/ready` is what makes that visible.

### Symptoms

- `/ready` returns 503 with `checks.webhooks.state = "backlog"` and
  `oldestPendingAgeSeconds` beyond `maxPendingAgeSeconds`
  (`READY_WEBHOOK_MAX_AGE_MS`, 15 minutes by default).
- `checks.webhooks.abandoned` above zero: those deliveries were given up on
  and will never be retried.
- The `SciWebhookBacklog` alert (`ops/alerts.yml`) fires when
  `webhook_deliveries_pending` has stayed above zero for fifteen minutes;
  `SciWebhookDeliveriesAbandoned` fires on the abandoned count.

### What to do

1. **Is the delivery loop running?** It runs in the dedicated webhook worker
   (`npm run start:webhooks`, `npm run dev:webhooks` in development); look for
   `sci-healthcare webhook worker running` and `webhook delivery started` at
   boot, and a recent `webhook delivery cycle failed` if it is erroring. A
   worker with no `webhook delivery started` line has webhooks disabled — check
   `WEBHOOK_URLS`, `WEBHOOK_ENDPOINTS` and `WEBHOOK_SECRET`.
2. **Is it the endpoint?** The log line `webhook delivery failed` carries
   `url`, `attempts`, `error` and `abandoned`. `HTTP 5xx`, `408` and `429`
   are retried; any other 4xx is permanent and abandons the delivery
   immediately. Fix the receiver, not this service: there is no way to make
   a clinic's endpoint accept a payload.
3. **Nothing is stuck, but the count is old.** Rows that were delivered or
   abandoned never disappear, and only pending rows affect `/ready`. If a
   backlog was cleared by hand and the gauge has not moved yet, wait one
   delivery interval (the loop scans the outbox every five seconds).
4. **Recovering a missed notification.** The events are still on chain and
   in `GET /vouchers/:id/events`; a receiver that comes back up should be
   pointed at the API, not replayed from the log. `txHash` and `ledger` in
   the failed line identify exactly what was missed.

Disabling webhooks (`WEBHOOK_URLS` empty) makes `/ready` report
`checks.webhooks.state = "disabled"` and stop degrading, which is what you
want only if you have decided those notifications are not being delivered at
all. Pending rows from before are then never drained.

## Rolling back a migration

Every migration directory has a matching `down.sql` beside `migration.sql`.
`./scripts/check-migration-rollbacks.sh` applies every migration to a
throwaway Postgres database, rolls them back one at a time, and checks that
both the schema and fixture data return to their previous state. CI runs it in
the migrations job on every pull request.

To roll back the latest migration by hand on Postgres, run its `down.sql` in a
transaction with the app stopped, then delete its row from
`"_prisma_migrations"`. Do not edit migration history in place while a
deployment is still running. The amount-column rollback below is the detailed
procedure for one specific migration.

## Rolling back the NUMERIC amount columns (#273)

Migration `20261119000001_amount_numeric_to_decimal` converted every i128
amount/price column on Postgres from `text` to `NUMERIC(39,0)`. The values are
integers, so converting back is lossless; only ordering returns to
lexicographic text order (and `Voucher.amountKey` keeps amount sorts correct).

1. Stop the API and the indexer (the conversion locks and rewrites the tables).
2. Run, in one transaction (`psql "$DATABASE_URL"`):

   ```sql
   BEGIN;
   ALTER TABLE "Voucher" DROP CONSTRAINT "voucher_amount_non_negative";
   ALTER TABLE "Voucher" DROP CONSTRAINT "voucher_settled_net_check";
   ALTER TABLE "Voucher" DROP CONSTRAINT "voucher_settled_fee_check";
   ALTER TABLE "Receipt" DROP CONSTRAINT "receipt_amount_non_negative";
   ALTER TABLE "Service" DROP CONSTRAINT "service_price_non_negative";

   ALTER TABLE "Voucher"            ALTER COLUMN "amount"     SET DATA TYPE text USING "amount"::text;
   ALTER TABLE "Voucher"            ALTER COLUMN "settledNet" SET DATA TYPE text USING "settledNet"::text;
   ALTER TABLE "Voucher"            ALTER COLUMN "settledFee" SET DATA TYPE text USING "settledFee"::text;
   ALTER TABLE "Receipt"            ALTER COLUMN "amount"     SET DATA TYPE text USING "amount"::text;
   ALTER TABLE "FaucetDrip"         ALTER COLUMN "amount"     SET DATA TYPE text USING "amount"::text;
   ALTER TABLE "Service"            ALTER COLUMN "price"      SET DATA TYPE text USING "price"::text;
   ALTER TABLE "ServicePriceChange" ALTER COLUMN "price"      SET DATA TYPE text USING "price"::text;

   ALTER TABLE "Voucher" ADD CONSTRAINT "voucher_amount_non_negative" CHECK ("amount" ~ '^[0-9]+$');
   ALTER TABLE "Voucher" ADD CONSTRAINT "voucher_settled_net_check" CHECK ("settledNet" IS NULL OR "settledNet" ~ '^[0-9]+$');
   ALTER TABLE "Voucher" ADD CONSTRAINT "voucher_settled_fee_check" CHECK ("settledFee" IS NULL OR "settledFee" ~ '^[0-9]+$');
   ALTER TABLE "Receipt" ADD CONSTRAINT "receipt_amount_non_negative" CHECK ("amount" ~ '^[0-9]+$');
   ALTER TABLE "Service" ADD CONSTRAINT "service_price_non_negative" CHECK ("price" ~ '^[0-9]+$');

   DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261119000001_amount_numeric_to_decimal';
   COMMIT;
   ```

3. Deploy the application version from before the change. The current code
   also runs against `text` columns (the shared client only converts values
   that Prisma returns as `Decimal`), so the order of steps 2 and 3 is not
   critical, but do not run `./scripts/use-postgres.sh` from this version
   against the rolled-back database: the schema it writes says `Decimal`.
4. Start the API and the indexer, and check `/ready`.

Before running the forward migration in production, its preflight reports any
row that is not a plain decimal integer of at most 39 digits and changes
nothing; fix those rows first.

## Uptime monitoring

Two layers watch the deployed service, and they answer different questions:

| Layer | Watches | Raises |
| --- | --- | --- |
| The `Uptime monitor` GitHub workflow (committed in this repo) | `/ready` every 30 minutes | A failed run and a red README badge |
| An external monitor (UptimeRobot below) | `/ready` every 5 minutes | Email to the alert contact |
| Prometheus rules in `ops/alerts.yml` | `/metrics` series | Indexer lag or stall, failed events, reconciliation drift, a pause held over an hour, 5xx rate, webhook backlog |

Neither of these can see the service get *slow*; they only prove `/ready`
stays green. A paging on latency would need response-time alerting, which
is outside the free plans this project runs on.

### The scheduled GitHub workflow

`.github/workflows/monitor.yml` curls
`https://sci-healthcare-api.onrender.com/ready` every 30 minutes, retrying
three times with a 120-second timeout so a Render free-tier cold start
(~30–60 s) does not fail the run. A red run means `/ready` did not return
2xx for several minutes, and the `Uptime monitor` badge in the README is
red from the moment the failing run is reported until a run passes again.

Two caveats, and the reason this is a backstop rather than the alerting
mechanism:

- Scheduled workflows can start several minutes late when GitHub's
  scheduler is busy.
- GitHub disables scheduled workflows after 60 days of repository
  inactivity. If the badge has not moved in weeks, check the Actions tab
  and re-enable the workflow.

### Setting up the external monitor (UptimeRobot, free plan)

The free plan covers a single monitor at a 5-minute interval with email
alerts, which is all this needs:

1. Create an account at <https://uptimerobot.com> and log in.
2. **Add New Monitor** → monitor type **HTTP(s)**.
3. Friendly name: `SCI Healthcare API`.
4. URL: `https://sci-healthcare-api.onrender.com/ready`
5. Monitoring interval: **5 minutes**.
6. Keep the expected status at `200` and the default alert threshold. The
   monitor should now appear on the dashboard with its status.
7. **Alert contact**: the maintainer listed in the README's Maintainers
   section ([@adelekevat](https://github.com/adelekevat)) — use that
   maintainer's email address so alerts land with the person who can act
   on them. The free plan includes email alerts; add more contacts in
   **My Settings → Alert Contacts** if that changes.

### Why `/ready` and not `/health`

`/health` is liveness: it proves the process answers HTTP, nothing else. An
API whose indexer silently stopped advancing, whose database has gone away,
or whose RPC is unreachable still returns `200` on `/health`. `/ready` runs
the real dependency checks — database, RPC, indexer lag against
`READY_MAX_LAG_LEDGERS`, retention gap, failed events, webhook backlog
against `READY_WEBHOOK_MAX_AGE_MS` — and returns **503** with the failing
check named. A 503 from this endpoint is a real alert, not a
transient failure to filter out.

### Cold-start false positives on Render's free tier

The service sleeps after ~15 minutes idle and the first request pays 30–60
seconds of wake-up time. Two consequences:

- Keep the monitor's timeout at 60 seconds or longer. A 5-second timeout
  will mark a healthy-but-waking service as down.
- Even with retries, expect the occasional recovery alert around a wake-up.
  If that becomes noisy, raise the alert threshold so two consecutive
  failed checks are needed before alerting — a real outage fails many
  checks in a row. Do not fix the noise by lengthening the interval; that
  only delays the real alert.

### Optional: swap the README badge to the external monitor

The README ships with the GitHub workflow badge because it works with no
account. Once an UptimeRobot monitor exists, shields.io can render its
status instead — see the monitor's **Settings** for its monitor-specific
API key and the shields.io `uptimerobot` badge URL — and the workflow
badge block in `README.md` can be replaced with it.

## Reproducing a bug from a checkpoint

```bash
npm run indexer:pause
npm run indexer:checkpoint -- --name before-bug     # writes checkpoints/before-bug.json.gz
npm run indexer:resume
# ... later
npm run indexer:pause
npm run indexer:rewind -- --name before-bug --yes   # replaces the read model
npm run indexer:resume                              # re-indexes from that ledger
```

Both commands refuse to run unless the indexer is paused and no lease is live
(a running indexer releases it on shutdown, or it expires within a minute).
Use the `:dev` variants in a checkout that has not been built.

- Do this on a copy of the database, not production: rewinding discards
  everything indexed since, and re-indexing queues webhooks again, so receivers
  get repeats. Leave the webhook variables unset on the copy.
- Re-indexing needs the RPC to still hold the ledgers after the checkpoint
  (or an archive endpoint).
- A checkpoint holds the whole read model, patient references included. Protect
  and delete it like a database backup.
## Common operational incidents

### Indexer lag

The indexer cursor trails the chain tip beyond `READY_MAX_LAG_LEDGERS`.

**What to check first**
- `GET /ready` → `checks.indexer` and `checks.lag`.
- `checks.rpcUrl` on `/ready` and `rpcUrls` on `/version`.
- Logs for `indexer poll failed` and `soroban rpc endpoint failing; switching to the next one`.
- `indexer_seconds_since_success` and `indexer_lag_ledgers` on `/metrics`.

**Steps**
1. Confirm the RPC is reachable and which endpoint is active.
2. If one endpoint is down, add a standby to `SOROBAN_RPC_URLS` and restart.
3. Wait for backoff to reset on the next successful cycle; no events are skipped.
4. If lag persists past the retention window, follow "Indexer falls outside the RPC retention window".

**When to escalate**
- Lag exceeds the RPC retention window (~7 days).
- No successful poll for more than 5 minutes (`SciIndexerStalled`).

### Database connection exhaustion

The API or indexer cannot acquire a database connection.

**What to check first**
- `GET /ready` → `checks.database`.
- Process logs for connection errors and slow queries (`DATABASE_SLOW_QUERY_MS`).
- Database provider metrics: active connections vs. pool limit.
- `DATABASE_POOL_SIZE` and `DATABASE_CONNECT_TIMEOUT_MS` settings.

**Steps**
1. Reduce `DATABASE_POOL_SIZE` if it exceeds the provider's limit.
2. Check for long-running queries or leaked connections; restart the process to clear a stuck pool.
3. Scale the database or split API and indexer to separate pools.
4. If migrations are pending, run `npm run db:migrate` before restarting.

**When to escalate**
- Exhaustion persists after restart.
- Connection count exceeds the provider's hard limit.

### Webhook backlog

Pending deliveries do not drain.

**What to check first**
- `GET /ready` → `checks.webhooks.state` and `oldestPendingAgeSeconds`.
- `webhook_deliveries_pending` and `webhook_deliveries_abandoned` on `/metrics`.
- Logs for `webhook delivery failed`, `webhook delivery cycle failed`.

**Steps**
1. Confirm the delivery loop is running (`webhook delivery started` at boot).
2. Check the receiver endpoint returns 2xx; fix 4xx/5xx on the receiver side.
3. For abandoned rows, replay the affected vouchers from the log after fixing the receiver.
4. Disable webhooks (`WEBHOOK_URLS` empty) only if notifications are intentionally dropped.

**When to escalate**
- Backlog older than `READY_WEBHOOK_MAX_AGE_MS` (15 minutes by default).
- Abandoned count above zero.

### Failed migrations

A migration fails to apply on boot.

**What to check first**
- Boot logs for `prisma migrate deploy` errors.
- `_prisma_migrations` table for failed entries.
- Schema diff: `npx prisma migrate diff`.

**Steps**
1. Do not edit applied migrations; create a new migration fixing the issue.
2. For a database created with `db push`, mark the initial migration applied:
   `npx prisma migrate resolve --applied 20260101000000_init`.
3. Restore from a backup if data is corrupted, then re-run migrations.
4. Verify with `npm run db:migrate` on a scratch database first.

**When to escalate**
- Migration fails on production data and cannot be reproduced locally.
- Schema drift between migrations and `schema.prisma`.

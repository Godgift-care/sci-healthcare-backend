# Environment

Every variable the service reads, with its type, default, example and validation rules. The Zod schema in `src/env.ts` is the source of truth and the process refuses to start when a required variable is missing or a value breaks its rule; `src/__tests__/env-docs.test.ts` fails when this table and the schema drift apart.

Types are the effective values after parsing: `integer` means a numeric string coerced to a whole number, `json` means a string parsed as JSON at startup, and `enum` lists the only accepted values. `—` in the Default column means the variable has no default and is either required or optional as shown.

[Back to the README](../README.md).

| Variable | Required | Type | Default | Example | Validation | What it does |
| --- | --- | --- | --- | --- | --- | --- |
| `NODE_ENV` | No | string | `development` | `production` | Any string; `production` forbids the wildcard `CORS_ORIGIN` `*` | Deployment environment used by the CORS rule and error behaviour |
| `PORT` | No | integer | `8080` | `8080` | Coerced integer greater than 0 | HTTP port the API listens on |
| `HOST` | No | string | `0.0.0.0` | `0.0.0.0` | Any string | Address the API binds to |
| `LOG_LEVEL` | No | enum | `info` | `info` | `fatal`, `error`, `warn`, `info`, `debug` or `trace` | pino log level |
| `CORS_ORIGIN` | No | string | `http://localhost:3000` | `https://sci-healthcare.vercel.app` | Comma-separated values, each a valid http(s) URL or `*`; `*` is rejected when `NODE_ENV=production` | Origins allowed to call the API from a browser |
| `CLAIM_URL_BASE` | No | url | `http://localhost:3000/vouchers` | `https://sci-healthcare.vercel.app/vouchers` | Valid URL | Public frontend base URL for the voucher claim page; `GET /vouchers/:id/qr` encodes `<CLAIM_URL_BASE>/<url-encoded voucher id>` |
| `MAINTENANCE_MODE` | No | enum | `false` | `true` | `true` or `false` | When `true`, every data route answers 503 with `Retry-After`; `/health` stays 200 (used during database restore) |
| `READY_MAX_LAG_LEDGERS` | No | integer | `120` | `120` | Coerced integer greater than or equal to 0 | Indexer lag in ledgers at which `/ready` reports degraded (503) |
| `READY_WEBHOOK_MAX_AGE_MS` | No | integer | `900000` | `900000` | Coerced integer greater than 0 | Age at which a pending webhook delivery makes `/ready` report a backlog and answer 503 |
| `API_KEY_HASHES` | No | string |  | `clinic-a:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08` | Comma-separated `name:sha256hex` pairs, at most two hashes per name; validated at boot, and invalid entries stop the process | Comma-separated `name:sha256hex` pairs. A request whose `X-API-Key` hashes to one of them is recognised and billed against `RATE_LIMIT_KEYED_MAX` instead of the public caps. Empty (the default) means no API keys are configured |
| `ADMIN_SIGNING_SECRET` | No | string |  | `admin-secret-0123456789` | Comma-separated keys; each key must be at least 16 characters; blank disables the admin surface | HMAC-SHA256 key(s) for signed admin endpoints, comma-separated for rotation |
| `RATE_LIMIT_KEYED_MAX` | No | integer | `1200` | `1200` | Coerced integer greater than 0 | Requests per minute allowed for a recognised API key, replacing the per-route public caps for that caller |
| `OPERATOR_API_KEY_HASHES` | No | string |  | `ops:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08` | Comma-separated `name:sha256hex` pairs validated like `API_KEY_HASHES`; blank refuses every request | Operator keys that may read `/v1/failures`. Separate from `API_KEY_HASHES`, which only raises rate limits |
| `WEBHOOK_DELIVERY_CONCURRENCY` | No | integer | `1` | `4` | Coerced integer from 1 to 16 | Webhook posts in flight at once. Higher drains a backlog faster but sends more load to receivers and does not keep delivery order |
| `WEBHOOK_DELIVERY_BATCH_SIZE` | No | integer | `50` | `100` | Coerced integer from 1 to 500 | Due deliveries taken per pass. Larger drains faster and holds more rows in memory |
| `EVENT_PRUNE_BATCH_SIZE` | No | integer | `500` | `1000` | Coerced integer from 1 to 5000 | Rows deleted per round trip when pruning events. Larger finishes sooner and locks more rows at once |
| `DATABASE_URL` | Yes | string | — | `file:./dev.db` | Non-empty string | Database connection string. SQLite paths resolve **relative to `prisma/`**; production uses a Postgres URL |
| `DATABASE_POOL_SIZE` | No | integer | — | `5` | Optional positive integer; applied only to Postgres URLs | Maximum Postgres connection pool size, applied via the `connection_limit` parameter; ignored on SQLite |
| `DATABASE_STATEMENT_TIMEOUT_MS` | No | integer | — | `10000` | Optional positive integer; applied only to Postgres URLs | Maximum Postgres query execution time, applied via `statement_timeout`; ignored on SQLite |
| `DATABASE_CONNECT_TIMEOUT_MS` | No | integer | `60000` | `60000` | Coerced integer greater than 0 | Maximum startup wait for the first database connection, using bounded exponential backoff |
| `DATABASE_SLOW_QUERY_MS` | No | integer | `500` | `500` | Coerced integer greater than or equal to 0 | A database query taking longer than this many milliseconds is logged and counted as slow, without recording its arguments or any beneficiary reference |
| `EVENT_RETENTION_DAYS` | No | integer | `0` | `365` | Coerced integer from 0 to 365 (`MAX_EVENT_RETENTION_DAYS`) | Archive `ContractEvent` rows older than this many days into `ContractEventArchive` and remove them from the hot log, in batches, for vouchers in a final status (`Settled`, `Refunded`) and for events that belong to no voucher. History of open vouchers is never archived. `0` keeps the full hot log forever |
| `STELLAR_NETWORK` | No | enum | `testnet` | `testnet` | `testnet`, `public` or `futurenet` | Stellar network; `NETWORK_PASSPHRASE` must match the passphrase for this network |
| `SOROBAN_RPC_URL` | No | url | — | `https://soroban-testnet.stellar.org` | Optional valid URL; used when `SOROBAN_RPC_URLS` is unset; at least one of the two RPC variables must be set at boot | Soroban RPC endpoint |
| `SOROBAN_RPC_URLS` | No | string | — | `https://rpc-a.example,https://rpc-b.example` | Optional comma-separated valid URLs, duplicates dropped; at least one of the two RPC variables must be set at boot | Comma-separated endpoints, tried in order on repeated failure |
| `SOROBAN_RPC_MAX_FAILURES` | No | integer | `3` | `3` | Coerced integer greater than 0 | Consecutive failures against one endpoint before the pool switches to the next |
| `INDEXER_ACCEPT_RETENTION_GAP` | No | enum | `false` | `true` | `true` or `false` | When the cursor is older than the RPC's retention window and no archive RPC is set, resume from the oldest available ledger instead of halting with a gap (RUNBOOK option B). Events in the skipped range are lost to this database |
| `INDEXER_ARCHIVE_RPC_URL` | No | url | — | `https://archive-rpc.example` | Optional http(s) URL; an empty or blank value is treated as unset | Full-history RPC used only by the backfill command; the live indexer never uses it |
| `NETWORK_PASSPHRASE` | Yes | string | — | `Test SDF Network ; September 2015` | Non-empty string; must equal the passphrase expected for `STELLAR_NETWORK` | Network passphrase used when building contract-read simulations |
| `REGISTRY_CONTRACT_ID` | Yes | string | — | `CAMU635NRFEHATJ6MTY5SI43IAZ43KHPFXAQDQAST2AHKCHLSGWHVE4V` | Exactly 56 characters | Clinic registry contract id; indexed for providers and admin history |
| `VOUCHER_CONTRACT_ID` | Yes | string | — | `CBPUQN6CNJCNGPKNEXB7UM4T7RINKQB7HQI5CXEOSQ5EFRHE4G4VKPSQ` | Exactly 56 characters | Voucher escrow contract id; indexed for vouchers |
| `RECEIPT_CONTRACT_ID` | Yes | string | — | `CBCJRI2BCZBMZNX77WWDC2NGSV4ZNAN5Q23XHYNBH6UTOQMPJHZGX5C7` | Exactly 56 characters | Care-receipt contract id; indexed for minted receipts |
| `USDC_CONTRACT_ID` | No | string | — | `CCRLJ7FEIKTR3GBT3VQQPSIJGRBO2WPNMVFKJDP6AYGJQWECOR4QVE5M` | Optional 56-character contract id when set; blank is treated as unset | Optional settlement-token (USDC) contract id |
| `FAUCET_CONTRACT_ID` | No | string | — | `CCB25WG7DQ2CSNXPTOHZO2PDZ324FQPZLH3LSNCCLWYM3FEH52GEXC47` | Optional 56-character contract id when set; blank is treated as unset | Testnet demo faucet; drips are counted in `/stats` when set |
| `DEPLOYMENTS` | No | json | — | `[{"type":"registry","contractId":"C...","fromLedger":123}]` | Optional JSON array of `{type, contractId, fromLedger, toLedger?}` where `type` is `registry`, `voucher` or `receipt`, `contractId` is 56 characters, `fromLedger` is a non-negative integer and `toLedger` is an optional non-negative integer; malformed JSON fails at boot | Previous contract deployments for redeployment support; the indexer subscribes to all listed contracts |
| `IPFS_GATEWAY_URL` | No | url | `https://ipfs.io/ipfs` | `https://gateway.pinata.cloud/ipfs` | Valid URL | Base URL of the gateway used to resolve `ipfs://<cid>` provider metadata pointers. The CID and path are appended to it |
| `PROVIDER_METADATA_TTL_MS` | No | integer | `86400000` | `86400000` | Coerced integer greater than 0 | How long a cached provider metadata document is trusted before the refresh pass re-requests it. The request is conditional on the stored ETag, so an unchanged document costs one `304` |
| `INDEXER_START_LEDGER` | No | integer | `0` | `4465529` | Coerced integer greater than or equal to 0 | Ledger to index from; `0` means start at the current tip and skip prior history |
| `INDEXER_POLL_MS` | No | integer | `5000` | `5000` | Coerced integer greater than 0 | Milliseconds between indexer polls once caught up |
| `INDEXER_HEALTH_INTERVAL_MS` | No | integer | `60000` | `60000` | Coerced integer greater than 0 | Milliseconds between structured indexer health log entries (processed rate, queue depth and error count); the first completed cycle always emits one |
| `INDEXER_PAGE_SIZE` | No | integer | `200` | `200` | Coerced integer from 1 to 1000 | Maximum contract events requested per RPC page |
| `RECONCILE_INTERVAL_MS` | No | integer | — | `3600000` | Optional positive integer; blank or unset disables automatic reconciliation | Interval for lease-holder reconciliation passes; each pass checks at most 100 non-terminal vouchers plus 25 terminal samples |
| `INDEXER_BACKOFF_MAX_MS` | No | integer | `60000` | `60000` | Coerced integer greater than 0 | Ceiling for the backoff applied after RPC failures |
| `SHUTDOWN_TIMEOUT_MS` | No | integer | `15000` | `15000` | Coerced integer greater than 0 | How long SIGTERM/SIGINT waits for the indexer cycle in flight before the process hard-exits |
| `WEBHOOK_URLS` | No | string |  | `https://clinic.example/hooks` | Comma-separated valid http(s) URLs; ignored when `WEBHOOK_ENDPOINTS` is set; when set without endpoints, `WEBHOOK_SECRETS` or `WEBHOOK_SECRET` is required | Endpoints sent a signed notification for each voucher event; blank (the default) disables webhooks |
| `WEBHOOK_ENDPOINTS` | No | json |  | `[{"url":"https://clinic.example/hooks","secret":"a-long-random-string","events":["voucher_settled"],"provider":"G..."}]` | JSON array of strict `{url, secret?, events?, provider?}` objects: `url` must be a unique http(s) URL, optional `secret` at least 16 characters, optional non-empty `events` array, optional 56-character `provider`; each endpoint needs its own secret or a fallback secret; malformed JSON, unknown fields or a bad entry fails at boot | Per-endpoint objects that replace `WEBHOOK_URLS` when set |
| `WEBHOOK_SECRET` | No | string |  | `a-long-random-string` | Minimum 16 characters when set; required when `WEBHOOK_URLS` is set without `WEBHOOK_ENDPOINTS` | HMAC-SHA256 key for the `X-SCI-Signature` header. Single-key form of `WEBHOOK_SECRETS` |
| `WEBHOOK_SECRETS` | No | string |  | `new-key,old-key` | Comma-separated keys, newest first; every key must be at least 16 characters; combined with `WEBHOOK_SECRET`, with `WEBHOOK_SECRETS` keys first | Multiple HMAC-SHA256 keys; every key signs each delivery so receivers can rotate without a synchronised cutover |
| `WEBHOOK_ALLOW_PRIVATE` | No | enum | `false` | `true` | `true` or `false` | Allow webhook and provider-metadata destinations in loopback, private, link-local or unique-local ranges; local development only |
| `SSE_HEARTBEAT_MS` | No | integer | `15000` | `15000` | Coerced integer greater than or equal to 250 | Idle interval between `: heartbeat` comments on `GET /stream` |
| `SSE_MAX_CONNECTIONS` | No | integer | `64` | `64` | Coerced integer greater than 0 | Concurrent `GET /stream` connections one process will hold; past that the route answers `503 stream_full` |
| `STATS_MIN_CELL` | No | integer | `5` | `5` | Coerced integer greater than or equal to 0; `0` disables suppression | Minimum voucher count per public reporting cell for public aggregate routes (`GET /countries`, `GET /stats/funnel`); smaller cells return null to prevent re-identification |
| `DATABASE_STATEMENT_TIMEOUT_LIST_MS` | No | integer | `3000` | `3000` | Coerced integer greater than 0; applied only to Postgres URLs | Postgres statement timeout for list and detail read routes (`/vouchers`, `/receipts`, `/providers`, `/services`, `/transactions`, `/feed`, `/governance`, `/attesters`, `/sponsors`); each class has its own Prisma client and connection pool |
| `DATABASE_STATEMENT_TIMEOUT_STATS_MS` | No | integer | `5000` | `5000` | Coerced integer greater than 0; applied only to Postgres URLs | Postgres statement timeout for aggregate statistics routes (`/stats`, `/stats/funnel`, `/stats/disputes`, `/stats/daily`); applied on a separate Prisma client and connection pool |
| `DATABASE_STATEMENT_TIMEOUT_EXPORT_MS` | No | integer | `60000` | `60000` | Coerced integer greater than 0; applied only to Postgres URLs | Postgres statement timeout for streamed CSV exports (`/vouchers.csv`); longer than the list and stats budgets and applied on its own Prisma client and connection pool |
| `DB_MAINTENANCE_ENABLED` | No | enum | `false` | `true` | `true` or `false` | Enable the background VACUUM ANALYZE and REINDEX scheduler (Postgres only) |
| `DB_MAINTENANCE_WINDOWS` | No | string | `02:00-04:00` | `02:00-04:00,14:00-15:00` | Comma-separated UTC `HH:MM-HH:MM` ranges; an invalid range stops the scheduler from starting | Low-traffic windows in which maintenance jobs may run |
| `DB_MAINTENANCE_VACUUM_INTERVAL_MS` | No | integer | `86400000` | `86400000` | Coerced integer greater than 0 | Minimum interval in milliseconds between scheduled VACUUM ANALYZE runs |
| `DB_MAINTENANCE_REINDEX_INTERVAL_MS` | No | integer | `604800000` | `604800000` | Coerced integer greater than 0 | Minimum interval in milliseconds between scheduled REINDEX runs |
| `DB_MAINTENANCE_REINDEX_TABLES` | No | string |  | `Voucher,Receipt` | Comma-separated plain SQL identifiers (`[A-Za-z_][A-Za-z0-9_]*`); anything else is rejected | Tables to REINDEX; blank reindexes the whole public schema |
| `DEGRADED_LAG_LEDGERS` | No | integer | `300` | `300` | Coerced integer greater than or equal to 0 | Indexer lag in ledgers above which reads carry staleness headers and expensive routes are shed with 503; `0` disables degraded mode |
| `INDEXER_NETWORKS` | No | string |  | `[{"name":"testnet","network":"testnet","schema":"testnet","rpcUrls":["https://soroban-testnet.stellar.org"],"registryContractId":"C...","voucherContractId":"C...","receiptContractId":"C..."}]` | Blank, or a JSON array of network objects; parsed and validated at startup | Networks to index in parallel into isolated schemas; blank uses the single `STELLAR_NETWORK` configuration |
| `INDEXER_WORKERS` | No | integer | `1` | `4` | Coerced integer from 1 to 64 | Worker threads that decode RPC events in parallel; projection still runs in ledger order. `1` disables the pool |
| `LOG_REDACT_FIELDS` | No | string | `beneficiaryRef,beneficiaryAddress,patientName,patientEmail,patientPhone` | `beneficiaryRef,patientName` | Comma-separated field names; dotted paths match nested fields | Fields redacted in structured logs and query parameters masked in logged request URLs. A beneficiary reference in a `/beneficiaries/<ref>` path is always masked |
| `SHUTDOWN_DRAIN_MS` | No | integer | `5000` | `5000` | Coerced integer greater than or equal to 0 | Grace period in milliseconds after `/ready` reports draining before the HTTP listener closes |

Set `INDEXER_START_LEDGER` to the deployment ledger. Leaving it at `0` starts at the current tip and silently skips all prior history. Soroban RPC also only retains a rolling window of ledgers (about 7 days on testnet) — an indexer that falls further behind than the window cannot catch up, and `/ready` will say so rather than pretend otherwise.

`READY_MAX_LAG_LEDGERS` (default `120`, about ten minutes at five seconds a ledger) is where `/ready` flips from 200 to 503. A free-tier demo can tolerate a much larger window than production, so tune it per deployment. `GET /ready` echoes it as `checks.maxLagLedgers`.

Pause and resume the indexer without changing environment variables or
redeploying:

```bash
npm run indexer:pause
npm run indexer:resume
```

The same actions are available as signed HTTP calls at
`POST /v1/admin/indexer/pause` and `/resume` when `ADMIN_SIGNING_SECRET` is set
(see `docs/api-reference.md`).

Pausing preserves the cursor and applies no events. `/ready` returns `503`
with `checks.indexer: "paused"` until indexing resumes. A read-model snapshot
can be moved to a new, empty migrated database with:

```bash
npm run snapshot:export -- --out sci-healthcare-snapshot.json.gz
npm run snapshot:import -- --file sci-healthcare-snapshot.json.gz
```

Snapshots include every table and the cursor, restore dates and 64-bit voucher
sequence values, and refuse to write into a non-empty database.

`READY_WEBHOOK_MAX_AGE_MS` (default `900000`, fifteen minutes) is the same idea for the webhook outbox: a delivery that has been pending longer than that makes `/ready` answer 503 with `checks.webhooks.state: "backlog"`. Every retry of a reachable endpoint resolves inside the backoff ceiling (six attempts within a few minutes), so an older row means the delivery loop is not draining, not that a clinic's endpoint is slow. With `WEBHOOK_URLS` unset the check reports `state: "disabled"` and never degrades.

`SOROBAN_RPC_URLS` is the failover list. Set it to two endpoints and an outage at the first one costs a few failed reads rather than an indexing stall; with one endpoint (or only `SOROBAN_RPC_URL` set) the behaviour is exactly as before. `GET /version` reports every configured endpoint and `GET /ready` reports the active one, both with any credentials redacted.

`SSE_HEARTBEAT_MS` and `SSE_MAX_CONNECTIONS` bound the live stream. The
heartbeat is what keeps an idle stream from being cut off by a proxy between the
client and the instance, so lower it only if the proxy timeout is lower;
15 seconds is comfortably inside the ~60 seconds Render and most CDNs allow.
The connection cap is a memory guard, not a security control: each open stream
is a socket and a subscription held for as long as the client keeps it, so
`SSE_MAX_CONNECTIONS` is how many the process will hold before answering
`503 stream_full`. A client that hits the cap retries — which is why
`GET /stream` is best-effort by design and the JSON routes stay the source of
truth. A free-tier instance with a handful of dashboards does not need many.

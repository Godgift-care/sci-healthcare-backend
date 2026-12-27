# Environment

Every variable the service reads. The Zod schema in `src/env.ts` is the source of truth and the process refuses to start when a required variable is missing; `src/__tests__/env-docs.test.ts` fails when this table and the schema drift apart.

[Back to the README](../README.md).

| Variable | Required | Default | Example | What it does |
| --- | --- | --- | --- | --- |
| `NODE_ENV` | No | `development` | `production` | Deployment environment; `production` rejects the wildcard `CORS_ORIGIN` `*` |
| `API_KEY_HASHES` | No | `` | `clinic-a:<sha256hex>,clinic-b:<sha256hex>` | Comma-separated `name:<sha256hex>` API key pairs; keyed requests get the higher `RATE_LIMIT_KEYED_MAX` budget and the name is the integrator identity for webhook delivery history |
| `RATE_LIMIT_KEYED_MAX` | No | `1200` | `1200` | Requests per minute allowed to each recognized API key |
| `PORT` | No | `8080` | `8080` | HTTP port the API listens on |
| `HOST` | No | `0.0.0.0` | `0.0.0.0` | Address the API binds to |
| `LOG_LEVEL` | No | `info` | `info` | pino log level: `fatal`, `error`, `warn`, `info`, `debug` or `trace` |
| `LOG_REDACT_FIELDS` | No | `beneficiaryRef,beneficiaryAddress,patientName,patientEmail,patientPhone` | `beneficiaryRef,patientName` | Comma-separated field names redacted in structured logs and masked in logged request URLs |
| `CORS_ORIGIN` | No | `http://localhost:3000` | `https://sci-healthcare.vercel.app` | Comma-separated origins allowed to call the API |
| `API_KEY_HASHES` | No |  | `sha256:...` | Comma-separated SHA-256 hashes of integrator API keys; each matching key gets the larger keyed rate-limit budget and its own metric label |
| `RATE_LIMIT_KEYED_MAX` | No | `1200` | `1200` | Per-minute request budget for clients presenting a valid API key; public clients keep the default budget |
| `MAINTENANCE_MODE` | No | `false` | `true` | When `true`, every data route answers 503 with `Retry-After`; `/health` stays 200 (used during database restore) |
| `READY_MAX_LAG_LEDGERS` | No | `120` | `120` | Indexer lag in ledgers at which `/ready` reports degraded (503) |
| `SHUTDOWN_DRAIN_MS` | No | `5000` | `5000` | Grace period in milliseconds after `/ready` reports draining before the HTTP listener closes |
| `READY_WEBHOOK_MAX_AGE_MS` | No | `900000` | `900000` | Age at which a pending webhook delivery makes `/ready` report a backlog and answer 503 |
| `API_KEY_HASHES` | No |  | `clinic-a:<sha256>,clinic-a:<sha256>` | Comma-separated `integrator-name:sha256hex` pairs for optional rate-limit keys; at most two hashes per integrator |
| `RATE_LIMIT_KEYED_MAX` | No | `1200` | `1200` | Requests per minute allowed to each recognized API key |
| `DATABASE_URL` | Yes | — | `file:./dev.db` | Database connection string. SQLite paths resolve **relative to `prisma/`**; production uses a Postgres URL |
| `DATABASE_CONNECT_TIMEOUT_MS` | No | `60000` | `60000` | Maximum startup wait for the first database connection, using bounded exponential backoff |
| `DATABASE_SLOW_QUERY_MS` | No | `500` | `500` | A database query taking longer than this many milliseconds is logged and counted as slow, without recording its arguments or any beneficiary reference |
| `DATABASE_POOL_SIZE` | No | — | `5` | Maximum Postgres connection pool size; applied via `connection_limit` parameter on Postgres URLs, ignored on SQLite |
| `DATABASE_SLOW_QUERY_MS` | No | `500` | `500` | Queries at or above this duration in milliseconds are logged as slow, with model and operation but no query values |
| `DATABASE_STATEMENT_TIMEOUT_MS` | No | — | `10000` | Maximum Postgres query execution time in milliseconds; applied via `statement_timeout` parameter on Postgres URLs, ignored on SQLite |
| `DB_MAINTENANCE_ENABLED` | No | `false` | `true` | Enable the background VACUUM ANALYZE and REINDEX scheduler |
| `DB_MAINTENANCE_WINDOWS` | No | `02:00-04:00` | `02:00-04:00,14:00-15:00` | Comma-separated UTC `HH:MM-HH:MM` low-traffic windows in which maintenance jobs may run |
| `DB_MAINTENANCE_VACUUM_INTERVAL_MS` | No | `86400000` | `86400000` | Minimum interval in milliseconds between scheduled VACUUM ANALYZE runs |
| `DB_MAINTENANCE_REINDEX_INTERVAL_MS` | No | `604800000` | `604800000` | Minimum interval in milliseconds between scheduled REINDEX runs |
| `DB_MAINTENANCE_REINDEX_TABLES` | No |  | `Voucher,Receipt` | Comma-separated tables to REINDEX; blank reindexes the whole public schema |
| `IPFS_GATEWAY_URL` | No | `https://ipfs.io/ipfs` | `https://gateway.pinata.cloud/ipfs` | Base URL of the gateway used to resolve `ipfs://<cid>` provider metadata pointers. The CID and path are appended to it; only http(s) gateways are accepted |
| `PROVIDER_METADATA_TTL_MS` | No | `86400000` | `86400000` | How long a cached provider metadata document is trusted before the refresh pass re-requests it. The request is conditional on the stored ETag, so an unchanged document costs one `304` |
| `EVENT_RETENTION_DAYS` | No | `0` | `365` | Archive `ContractEvent` rows older than this many days into `ContractEventArchive` and remove them from the hot log, in batches, for vouchers in a final status (`Settled`, `Refunded`) and for events that belong to no voucher. Each batch copies and deletes in one transaction, so no event is lost; repeat runs are idempotent. History of open vouchers is never archived. Integer `0`–`365`; `0` (default) keeps the full hot log forever |
| `OPERATOR_API_KEY_HASHES` | No | `` | `ops:<sha256hex>` | Comma-separated `name:sha256hex` keys that may read `/v1/failures`. Blank refuses every request. Separate from `API_KEY_HASHES`, which only raises rate limits |
| `WEBHOOK_DELIVERY_CONCURRENCY` | No | `1` | `4` | Webhook posts in flight at once, 1 to 16. Higher drains a backlog faster but sends more load to receivers and does not keep delivery order |
| `WEBHOOK_DELIVERY_BATCH_SIZE` | No | `50` | `100` | Due deliveries taken per pass, 1 to 500. Larger drains faster and holds more rows in memory |
| `EVENT_PRUNE_BATCH_SIZE` | No | `500` | `1000` | Rows deleted per round trip when pruning events, 1 to 5000. Larger finishes sooner and locks more rows at once |
| `STELLAR_NETWORK` | No | `testnet` | `testnet` | Stellar network: `testnet`, `public` or `futurenet` |
| `SOROBAN_RPC_URL` | No | — | `https://soroban-testnet.stellar.org` | Soroban RPC endpoint (used when `SOROBAN_RPC_URLS` is unset) |
| `SOROBAN_RPC_URLS` | No | — | `https://rpc-a.example,https://rpc-b.example` | Comma-separated endpoints, tried in order on repeated failure |
| `SOROBAN_RPC_MAX_FAILURES` | No | `3` | `3` | Consecutive failures against one endpoint before switching |
| `INDEXER_ARCHIVE_RPC_URL` | No | — | `https://archive-rpc.example` | Optional full-history RPC used by the backfill command and by automatic backfill of detected ledger gaps |
| `INDEXER_NETWORKS` | No |  | `[{"name":"testnet","network":"testnet","schema":"testnet","rpcUrls":["https://soroban-testnet.stellar.org"],"registryContractId":"C...","voucherContractId":"C...","receiptContractId":"C..."}]` | Optional JSON array of networks to index in parallel into isolated schemas; blank uses the single `STELLAR_NETWORK` configuration |
| `NETWORK_PASSPHRASE` | Yes | — | `Test SDF Network ; September 2015` | Network passphrase used when building contract-read simulations |
| `REGISTRY_CONTRACT_ID` | Yes | — | `CAMU635NRFEHATJ6MTY5SI43IAZ43KHPFXAQDQAST2AHKCHLSGWHVE4V` | Clinic registry contract id; indexed for providers and admin history |
| `VOUCHER_CONTRACT_ID` | Yes | — | `CBPUQN6CNJCNGPKNEXB7UM4T7RINKQB7HQI5CXEOSQ5EFRHE4G4VKPSQ` | Voucher escrow contract id; indexed for vouchers |
| `RECEIPT_CONTRACT_ID` | Yes | — | `CBCJRI2BCZBMZNX77WWDC2NGSV4ZNAN5Q23XHYNBH6UTOQMPJHZGX5C7` | Care-receipt contract id; indexed for minted receipts |
| `USDC_CONTRACT_ID` | No | — | `CCRLJ7FEIKTR3GBT3VQQPSIJGRBO2WPNMVFKJDP6AYGJQWECOR4QVE5M` | Optional settlement-token (USDC) contract id, validated when set |
| `FAUCET_CONTRACT_ID` | No | — | `CCB25WG7DQ2CSNXPTOHZO2PDZ324FQPZLH3LSNCCLWYM3FEH52GEXC47` | Testnet demo faucet; optional, drips counted in `/stats` when set |
| `DEPLOYMENTS` | No | — | `[{"type":"registry","contractId":"C...","fromLedger":123}]` | Optional JSON array of previous contract deployments for redeployment support |
| `INDEXER_START_LEDGER` | No | `0` | `4465529` | Ledger to index from; `0` means start at the current tip and skip prior history |
| `INDEXER_POLL_MS` | No | `5000` | `5000` | Milliseconds between indexer polls once caught up |
| `INDEXER_HEALTH_INTERVAL_MS` | No | `60000` | `60000` | Milliseconds between structured indexer health log entries (processed rate, queue depth and error count); the first completed cycle always emits one |
| `INDEXER_PAGE_SIZE` | No | `200` | `200` | Maximum contract events requested per RPC page; valid range is 1–1000 |
| `INDEXER_WORKERS` | No | `1` | `4` | Worker threads used to decode RPC events in parallel; valid range is 1–64. `1` decodes inline. Projection stays ordered in the single-writer transaction |
| `RECONCILE_INTERVAL_MS` | No | — | `3600000` | Optional interval in milliseconds for lease-holder reconciliation passes; unset disables automatic reconciliation, and each pass checks at most 100 non-terminal vouchers plus 25 terminal samples |
| `INDEXER_BACKOFF_MAX_MS` | No | `60000` | `60000` | Ceiling for the backoff applied after RPC failures |
| `SHUTDOWN_TIMEOUT_MS` | No | `15000` | `15000` | How long SIGTERM/SIGINT waits for the indexer cycle in flight before the process hard-exits |
| `STATS_MIN_CELL` | No | `5` | `5` | Minimum sample count before a clinic or service statistic is shown; smaller cells are suppressed |
| `SSE_HEARTBEAT_MS` | No | `15000` | `15000` | Idle interval between `: heartbeat` comments on `GET /stream` |
| `SSE_MAX_CONNECTIONS` | No | `64` | `64` | Concurrent `GET /stream` connections one process will hold; past that the route answers `503 stream_full` |
| `STATS_MIN_CELL` | No | `5` | `5` | Minimum voucher count per reporting cell for public aggregate stats routes; smaller cells are suppressed to prevent re-identification; `0` disables suppression |
| `WEBHOOK_URLS` | No |  | `https://clinic.example/hooks` | Comma-separated endpoints sent a signed notification for each voucher event; blank (the default) disables webhooks. Ignored when `WEBHOOK_ENDPOINTS` is set |
| `WEBHOOK_ENDPOINTS` | No |  | `[{"url":"https://clinic.example/hooks","secret":"a-long-random-string","events":["voucher_settled"],"provider":"G...","maxAttempts":3,"backoff":{"strategy":"linear","baseMs":10000,"maxMs":60000}}]` | JSON array of per-endpoint objects (`url`, optional `secret`, `events`, `provider`, `maxAttempts`, `backoff`/`backoffStrategy`/`baseMs`/`maxMs`); replaces `WEBHOOK_URLS` when set, and invalid JSON fails at startup |
| `WEBHOOK_SECRET` | No |  | `a-long-random-string` | HMAC-SHA256 key for the `X-SCI-Signature` header; blank by default, required (min 16 characters) when an endpoint is set. Single-key form of `WEBHOOK_SECRETS` |
| `WEBHOOK_SECRETS` | No |  | `new-key,old-key` | Comma-separated HMAC-SHA256 keys, newest first; every key signs each delivery so receivers can rotate without a synchronised cutover |
| `WEBHOOK_ALLOW_PRIVATE` | No | `false` | `true` | Allow webhook and provider-metadata destinations in loopback/private/link-local/unique-local ranges; local development only |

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

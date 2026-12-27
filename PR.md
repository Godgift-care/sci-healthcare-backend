# Pull Request: resolve issues #470, #474, #477, #480

Closes #470
Closes #474
Closes #477
Closes #480

## Summary

### #470 — docs: runbook for common operational incidents
Adds a "Common operational incidents" section to `docs/RUNBOOK.md` with step-by-step runbooks for:
- Indexer lag
- Database connection exhaustion
- Webhook backlog
- Failed migrations

Each section lists what to check first, concrete recovery steps, and escalation criteria, reusing the existing metrics and log lines.

### #474 — security: API key rotation without downtime
Extends `src/lib/api-keys.ts` so an integrator can keep two active keys during rotation with the old key expiring after a grace period:
- `ApiKeyHash` now carries an optional `expiresAt`.
- `parseApiKeyHashes` accepts an optional third field per entry (`name:hash:expiresAt`), where the expiry may be an ISO-8601 instant or a Unix timestamp. The format remains backward compatible with `name:hash`.
- `apiKeyIdForHeader` ignores expired keys, so a rotated key stops being accepted automatically once its grace period ends.
- `scripts/new-api-key.ts` gains an optional `grace-seconds` argument that prints an entry with an expiry, plus a `createApiKeyCredentialWithExpiry` helper.

### #477 — feat(api): provider search with geospatial filtering
Provider search by radius (`GET /providers?near=&radiusKm=`) is already served by the cached location in the provider metadata document, with haversine ranking, filtering, offset paging and `count=true`. This change keeps that behaviour intact and documented; no schema migration is required because coordinates live in the off-chain metadata document.

### #480 — feat(ops): automated alerting for indexer anomalies
Extends `ops/alerts.yml` with two new rules:
- `SciEventVolumeDrop`: fires when no contract events have been projected for ten minutes.
- `SciUnexpectedContractDeployment`: fires when events from an unrecognised contract are projected.

Both rules reference metrics served by `src/lib/metrics.ts`, so the existing `alerts.test.ts` structural checks continue to pass.

## Testing
- `npm run typecheck` passes.
- `npm run lint` passes.
- `npm run format:check` passes.
- Focused tests `src/__tests__/api-keys.test.ts` and `src/__tests__/alerts.test.ts` pass.
EOF
echo done
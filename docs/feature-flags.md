# Feature flags

Rollout switches for new API features (#479). Each flag is one row in the
`FeatureFlag` table (`docs/data-dictionary.md`); no deploy or restart is needed
to change it. Requests are bucketed deterministically so a feature can go from
0% to 10% to 50% to 100% without kicking already-enabled callers back out.

## The table

A flag has four operator-controlled fields:

| Field | Meaning |
| --- | --- |
| `key` | Primary key. The name a route or handler checks. |
| `enabled` | Master switch. `false` turns the feature off for everyone. |
| `rolloutPercentage` | `0` to `100`. The percentage of subjects in the rollout. Values outside the range are clamped. |
| `description` | Optional note for operators. |

Set a flag with SQL (works on SQLite and Postgres), or edit the row in any
database client:

```sql
INSERT INTO "FeatureFlag" ("key", "enabled", "rolloutPercentage", "description", "createdAt", "updatedAt")
VALUES ('new-api-feature', true, 10, '10 percent rollout', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP);

UPDATE "FeatureFlag"
SET "enabled" = true, "rolloutPercentage" = 50, "updatedAt" = CURRENT_TIMESTAMP
WHERE "key" = 'new-api-feature';
```

A missing row is the same as `enabled = false`.

## Protecting a route

Add `featureFlag` to the route's `config`. The middleware answers `404` with
the normal `route_not_found` envelope when the caller is outside the rollout,
so the disabled route is not discoverable:

```ts
app.get(
  '/new-feature',
  { config: { featureFlag: 'new-api-feature' } },
  async () => ({ ok: true }),
);
```

A handler can also check flags itself, for example to change one field or a
branch inside an existing route:

```ts
const enabled = await req.featureFlags?.isEnabled('new-api-feature');
```

`request.featureFlags` is always present after the middleware runs. Checks are
lazy: a route that never asks about a flag costs no extra database query. The
first check in one request loads all flags once and reuses them for the rest of
that request. If the lookup fails, every flag is treated as off (fail closed).

## Who is in the rollout

The subject is chosen from the request:

- A configured API key: its SHA-256 id (`api_key:<hash>`), so a caller keeps
  the same bucket across IP addresses.
- Otherwise the client IP (`ip:<address>`), using Fastify's `trustProxy`
  setting, so `X-Forwarded-For` is honoured behind a proxy.

The bucket is the FNV-1a hash of `"<flag key>:<subject>"` reduced to `0`-`99`;
the flag is on when the bucket is below `rolloutPercentage` (after `enabled`
is checked). Different flag keys hash independently. Changing a flag takes
effect on the next request because the middleware reads the table per request.

## Scope

This is intentionally small: flags are read by the HTTP API only, not by the
indexer, and they are not part of read-model snapshots. Restoring a snapshot
leaves the existing flags untouched.

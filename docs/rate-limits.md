# Rate limits and quotas

The SCI Healthcare API is a public, read-only service. Rate limits keep the
free-tier database and RPC budget protected from scraping and accidental
bursts. They are not authentication: a recognized API key only changes which
bucket a caller is counted in and raises the ceiling. It does not grant
access to any route or data.

[Back to the README](../README.md).

## Strategy

Limits are enforced by `@fastify/rate-limit` in `src/app.ts`, using the route
budgets in `src/lib/rate-limits.ts`.

- **Window:** a fixed one-minute window per client. Counters live in the
  process's memory, so each API instance keeps its own counters and a restart
  or Render cold start resets them. With more than one replica, a client's
  effective limit can be up to the number of replicas it reaches.
- **Bucket identity:** a request with a valid `x-api-key` is counted in a
  bucket keyed by the matched key hash. A missing, invalid, or rotated-out key
  falls back to the caller's IP address (with `trustProxy` enabled, the
  forwarded client address). Requests from one IP share one anonymous bucket.
- **Multiple keys:** each configured hash for an integrator has its own
  bucket. Two active hashes (the rotation overlap allowed by
  `API_KEY_HASHES`) do not share a quota.
- **Per-process state:** limits are not shared through Redis or a database, so
  a self-hosted deployment behind a load balancer should either use one API
  instance or size limits for the number of replicas.

## Quotas

| Caller | Ordinary routes | List and feed routes |
| --- | --- | --- |
| Anonymous (per IP) | `120` requests/min | `30` requests/min |
| Recognized API key | `RATE_LIMIT_KEYED_MAX` (default `1200` requests/min) | `RATE_LIMIT_KEYED_MAX` (default `1200` requests/min) |

The ordinary ceiling is `DEFAULT_RATE_LIMIT_PUBLIC_MAX` and the list ceiling is
`LIST_ROUTE_PUBLIC_MAX` in `src/lib/rate-limits.ts`. List routes scan the read
model and cost more than point lookups, so they use the tighter anonymous
limit; examples include `GET /vouchers`, `GET /providers`, `GET /receipts`,
`GET /sponsors` and the feed. Recognized keys receive the same
`RATE_LIMIT_KEYED_MAX` ceiling on both classes.

There is one quota value for all recognized keys (`RATE_LIMIT_KEYED_MAX`),
not a separate number per integrator. A deployment changes the ceiling for
every recognized key at once.

`GET /metrics` and `GET /.well-known/security.txt` are exempt from rate
limiting so monitoring and RFC 9116 scanners can always reach them.

## Response headers and 429s

Rate-limited responses expose the IETF draft headers (also listed in CORS
`Access-Control-Expose-Headers`):

- `RateLimit-Limit` — the ceiling for the bucket.
- `RateLimit-Remaining` — requests left in the current window.
- `RateLimit-Reset` — seconds until the window resets.

When a caller exceeds its bucket, the API answers HTTP `429` with
`Retry-After` in seconds and the standard error envelope:

```json
{ "error": "rate_limited", "message": "Too many requests" }
```

`message` is localized from `Accept-Language`; switch on `error`, not the
message. Clients should back off using `Retry-After` (or `RateLimit-Reset`)
instead of retrying in a tight loop, and should reuse responses with the
`ETag`/`Cache-Control` headers the read routes send.

## API keys and per-key quotas

API keys identify an integrator for rate limiting only. Generate a key with
the operator command:

```bash
npm run apikey:new -- <integrator-name>
```

The command prints the secret once and the `API_KEY_HASHES` entry to add to
the deployment. Only the SHA-256 hash is stored; send the secret in the
`x-api-key` request header. `API_KEY_HASHES` accepts up to two active hashes
per integrator so a key can be rotated without a hard cutover. A recognized
key receives `RATE_LIMIT_KEYED_MAX` requests per minute (default `1200`),
regardless of whether the route is an ordinary or a list route.

Keep the secret out of source control, URLs, screenshots and issue comments.
A leaked key can be replaced by generating a new one and removing the old
hash after the overlap window.

## Requesting higher limits

Integrators who need a higher quota or an API key should open an issue in
[the backend repository](https://github.com/Godgift-care/sci-healthcare-backend/issues/new)
with:

- the organization or integrator name,
- the endpoints and expected request rate (requests per minute, with peak
  burst),
- the intended use (for example a clinic dashboard, a public directory, or a
  one-off export), and
- whether the traffic comes from fixed IP addresses.

Maintainers review the request, run `npm run apikey:new -- <integrator-name>`
for an approved integrator, set the printed hash in `API_KEY_HASHES`, and
raise `RATE_LIMIT_KEYED_MAX` on the deployment when the default keyed quota is
not enough. For a self-hosted deployment, the operator makes the same change
in that deployment's environment. Anonymous callers with fixed NAT/IP
addresses can also ask for a key so their traffic moves out of the shared
per-IP bucket.

If your traffic is already within the anonymous limits, no key is required.
Use pagination (`limit`/`cursor`) instead of very large `limit` values, honour
`429` backoff, and use `GET /stream` for live updates instead of polling list
routes in a tight loop.

# Webhook integration guide

A step-by-step guide for third-party developers who receive SCI Healthcare voucher events: register an endpoint, verify each signature, deduplicate deliveries, and handle retries safely. For the full delivery internals — outbox, breaker and exact constants — see the [webhook reference](webhooks.md).

[Back to the README](../README.md).

## Before you start

- A public `https` endpoint that accepts `POST` with a JSON body and answers
  `2xx` within a few seconds. Loopback and private destinations are refused in
  production; see Step 6 for local development.
- A signing secret of at least 16 characters. Generate one with
  `openssl rand -hex 32` and store it in your secret manager.
- A place to persist the `X-SCI-Delivery` id of every processed request, in the
  same transaction as the effect it describes.

Events are delivered at least once and can arrive out of order. Design every
handler to be idempotent and to tolerate `voucher_settled` arriving before an
earlier `voucher_claimed`.

## Step 1 — Register your endpoint

An operator registers your endpoint in the deployment's environment variables.
There are two forms, and `WEBHOOK_ENDPOINTS` replaces `WEBHOOK_URLS` when set:

```json
[
  {
    "url": "https://clinic-a.example/hooks/sci",
    "secret": "a-long-random-string-at-least-16-chars",
    "events": ["voucher_created", "voucher_claimed", "voucher_settled"],
    "provider": "GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK"
  },
  { "url": "https://analytics.example/hooks/sci", "events": ["voucher_settled"] }
]
```

| Field | Required | Meaning |
| --- | --- | --- |
| `url` | Yes | Destination that receives the `POST`. Must be `http(s)` and unique in the list. |
| `secret` | No | Per-endpoint signing key, at least 16 characters. Omit it to use `WEBHOOK_SECRETS` or `WEBHOOK_SECRET`. |
| `events` | No | Non-empty list of event names this endpoint wants. Omit it for every event. |
| `provider` | No | One clinic's 56-character Stellar address. Omit it for every clinic. |

Registration is validated at service startup. Malformed JSON, an unknown
property, a duplicate or invalid URL, a bad provider address, or an endpoint
with no usable secret stops the process with the offending entry named, so
webhooks never start half-configured. Filters are applied when the outbox row
is written: a filtered-out event creates no row and costs no retry.

The event names are `voucher_created`, `voucher_claimed`, `voucher_attested`,
`voucher_disputed`, `voucher_settled`, `voucher_refunded`, `provider.registered`,
`provider.status_changed` and `service.price_changed`. The environment
variables are listed in the [environment reference](environment.md).

## Step 2 — Receive a delivery

Each delivery is one `POST` with a JSON body and these headers:

| Header | Example | Meaning |
| --- | --- | --- |
| `X-SCI-Signature` | `9f2c…` | Hex HMAC-SHA256 of the raw request body. With multiple keys, one digest per key, comma-separated, newest first. |
| `X-SCI-Delivery` | `0b6f1e0a-…` | The outbox row id. Stable across every retry of one delivery and different for another endpoint or event. |
| `X-SCI-Attempt` | `1` | 1-based attempt number: `1` on the first POST, `2` on the first retry, and so on. |

A voucher event body looks like this:

```json
{
  "event": "voucher_settled",
  "voucherId": "42",
  "status": "Settled",
  "txHash": "deadbeef...",
  "ledger": 123456
}
```

`txHash` is omitted when the RPC did not report one. The body never carries a
beneficiary reference or the clinic filter, so it reveals that a voucher moved,
not who it was for.

Answer `2xx` (for example `204 No Content`) only after you have durably
accepted the event. Any `5xx`, `408`, `429` or network error is retried. Any
other `4xx` is treated as permanent and abandoned immediately, so do not answer
`400` for a temporary problem.

## Step 3 — Verify the signature

Verify against the exact bytes you received. Do not parse and re-serialise the
JSON first, because that can change the bytes and break the digest.

1. Read the raw body as a buffer.
2. Split `X-SCI-Signature` on commas and trim each digest.
3. Compute `HMAC-SHA256(rawBody, secret)` as lowercase hex with your signing
   key.
4. Accept the delivery when any received digest matches any configured key;
   otherwise answer `401` and do not process the body.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

function signatureMatches(rawBody: Buffer, header: string | undefined, keys: string[]): boolean {
  const received = (header ?? '')
    .split(',')
    .map((digest) => digest.trim())
    .filter(Boolean);
  if (received.length === 0) return false;

  return keys.some((key) => {
    const expected = createHmac('sha256', key).update(rawBody).digest('hex');
    return received.some(
      (digest) =>
        digest.length === expected.length &&
        timingSafeEqual(Buffer.from(digest), Buffer.from(expected)),
    );
  });
}
```

During key rotation, `X-SCI-Signature` carries one digest per key, newest
first. Accept the request when any digest matches your current key, switch
receivers to the new key at their own pace, then remove the old key from
`WEBHOOK_SECRETS`. Keep the retired key longer than the retry window so an
in-flight retry signed before the removal still verifies.

## Step 4 — Deduplicate deliveries

The same event can be delivered more than once: a timeout after your handler
committed, a crash before the sender recorded the response, or a manual replay
of the outbox. Deduplicate on `X-SCI-Delivery`, not on the body:

```ts
app.post('/hooks/sci', async (req, res) => {
  if (!signatureMatches(req.rawBody, req.header('x-sci-signature'), [process.env.WEBHOOK_SECRET!])) {
    return res.sendStatus(401);
  }
  const deliveryId = req.header('x-sci-delivery');
  if (!deliveryId) return res.sendStatus(400);

  await db.transaction(async (tx) => {
    const inserted = await tx.processedDelivery.insertIfAbsent(deliveryId);
    if (!inserted) return; // already processed: acknowledge again below
    await applyEvent(tx, JSON.parse(req.rawBody.toString('utf8')));
  });

  res.sendStatus(204);
});
```

Insert the delivery id and the effect it causes in one database transaction.
Checking a deduplication key before the transaction and recording it after
leaves a window where a crash or concurrent retry processes the same event
twice.

## Step 5 — Handle retries and failures

The sender retries failed deliveries with exponential backoff and gives up
after six attempts:

| Failed attempt | Backoff | Outcome of the next attempt |
| --- | --- | --- |
| 1 | 5 s | retried |
| 2 | 10 s | retried |
| 3 | 20 s | retried |
| 4 | 40 s | retried |
| 5 | 80 s | retried |
| 6 | n/a | abandoned |

Because the dispatcher polls for due rows every five seconds, a retry starts
between the backoff and the backoff plus one poll. A permanent `4xx` (any `4xx`
other than `408` and `429`) abandons the delivery on the spot; a `5xx`, `408`,
`429` or network error counts as retryable.

After five consecutive failed deliveries to one endpoint, its circuit breaker
opens for thirty seconds and the dispatcher pauses that endpoint's rows without
counting attempts. After the cooldown one probe delivery is sent; success
closes the breaker and releases the held rows oldest first.

Your receiver must assume:

- **At-least-once delivery.** A repeat of the same `X-SCI-Delivery` is safe to
  acknowledge with `204` without applying it again.
- **No cross-event ordering.** A newer event can be delivered before an older
  one whose retry is backing off. Use `ledger` in the body as the ordering key
  when order matters.
- **Independent endpoints.** Each endpoint has its own retry state, so your
  endpoint's failures never delay another receiver.
- **No replay from the sender.** Once a delivery is marked delivered or
  abandoned, it is not sent again. If you lose events during a long outage,
  read the current state from the API — for example
  `GET /vouchers/{id}/events` — instead of waiting for a re-send.

## Step 6 — Local development and testing

Send a signed test `ping` to your endpoint without waiting for a real voucher
event:

```sh
npm run webhooks:ping -- --url https://your-host.example/hooks/sci --secret "$WEBHOOK_SECRET"
```

`--secret` defaults to `WEBHOOK_SECRET`. The command sends
`{"event":"ping","sentAt":"..."}` with the same raw-body HMAC-SHA256 in
`X-SCI-Signature`, prints the status and latency, and exits non-zero when the
answer is not `2xx`.

For a local endpoint on `127.0.0.1`, set `WEBHOOK_ALLOW_PRIVATE=true` in the
development deployment. Otherwise the server refuses private, loopback,
link-local and unique-local addresses and abandons the delivery. Leave the flag
off in production.

## Step 7 — Monitor your endpoint

`GET /ready` reports `checks.webhooks` with `state` (`ok`, `backlog` or
`disabled`), `pending`, `abandoned`, `oldestPendingAgeSeconds` and
`maxPendingAgeSeconds`. A delivery pending longer than
`READY_WEBHOOK_MAX_AGE_MS` (fifteen minutes by default) makes `/ready` answer
`503`, which tells operators the delivery loop is not draining. `/metrics`
exposes `webhook_deliveries_pending` and `webhook_deliveries_abandoned`; a
non-zero abandoned count means events were permanently dropped and should be
reconciled from the API.

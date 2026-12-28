# Error catalogue

Every error response this API sends, and what to do about each one.

[Back to the API reference](api-reference.md).

## Format

Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details, served as
`application/problem+json` whatever layer refused the request:

```json
{
  "type": "https://github.com/Godgift-care/sci-healthcare-backend/blob/main/docs/errors.md#voucher_not_found",
  "title": "Voucher not found",
  "status": 404,
  "detail": "Voucher not found",
  "instance": "/v1/vouchers/999999",
  "error": "voucher_not_found",
  "message": "Voucher not found"
}
```

| Member | Meaning |
| --- | --- |
| `type` | A URI for the kind of problem. It opens the matching section below. |
| `title` | The kind of problem in English, the same for every occurrence. |
| `status` | The HTTP status code, repeated in the body. |
| `detail` | What went wrong this time, in the language `Accept-Language` asked for. |
| `instance` | The path that was refused, without its query string. Absent only when the request was too malformed to have one. |
| `error` | The stable code to switch on. Never translated. |
| `message` | The same text as `detail`, for clients written before this format. |
| `details` | Structured extras, such as the validation issues. Present only when there are any. |

`error`, `message` and `details` are RFC 9457 extension members. They are the whole body this API
sent before it adopted the RFC, and `/v1` keeps them under the
[API versioning policy](api-policy.md).

`GET /ready` is not an error when it answers `503`: a failed readiness check is a report, so it
keeps its own `application/json` body.

## Invalid requests

Repeating the same request gives the same answer; change it first.

### bad_request

`400`, or another `4xx` in `status`. The request was refused before a route handled it: a
parameter failed the route's schema, the URL could not be decoded, or a parameter was too long
(`414`). `details` holds the schema issues when there are any.

### payload_too_large

`413`. The request body is bigger than this API reads: 64 KiB. No route needs a body near that size.

### payload_too_deep

`400`. The JSON body nests objects or arrays more than 32 levels deep.

### invalid_query

`400`. A query or path parameter is malformed or out of range. `details` lists each issue with
the `path` of the parameter.

### invalid_cursor

`400`. The `cursor` was not issued by this route, or belongs to another `sort` or `order`. Start
again without one.

### invalid_code

`400`. A service code in the path is not a non-negative integer.

### invalid_limit

`400`. `limit` is not an integer from 1 to 100.

### unknown_fields

`400`. `?fields=` names a field the route does not return. `details` has the `unknown` names and
the `allowed` list.

### filter_required

`400`. The route does not serve unfiltered lists. `detail` names the filters it accepts.

### method_not_allowed

`405`. The path exists but not for this method. The `Allow` header lists the ones that work.

### webhook_subscription_exists

`409`. A webhook subscription already uses this URL.

### webhook_delivery_not_failed

`409`. `POST /webhooks/deliveries/{id}/retry` only requeues an abandoned delivery; this one is
still pending or was delivered.

### invalid_url

`400`. The URL is not a valid http(s) URL, or it resolves to a private or loopback destination
that webhook delivery refuses.

## Nothing found

### route_not_found

`404`. No route serves this path.

### provider_not_found

`404`. The registry has no clinic with this address.

### service_not_found

`404`. No active clinic offers this service code.

### voucher_not_found

`404`. No voucher with this id has been indexed.

### receipt_not_found

`404`. The voucher has no receipt, usually because it has not settled.

### dispute_not_found

`404`. No dispute has been raised for the given voucher.

### attester_not_found

`404`. No attester with this address has been indexed.

### sponsor_not_found

`404`. The matching desk has never seen this sponsor.

### webhook_subscription_not_found

`404`. No webhook subscription has this id.

### webhook_delivery_not_found

`404`. No webhook delivery has this id.

### unsupported_api_version

`404`. The path names an API version this build does not serve (for example `/v3/...`).
`details.supportedVersions` lists the versions that exist.

### failure_not_found

`404`. No unresolved projection failure has this id; it was never recorded, or it has since been
resolved.

## Not allowed

### unauthorized

`401`. The route needs an operator API key. Send one in `x-api-key` that is listed in
`OPERATOR_API_KEY_HASHES`.

### admin_disabled

`503`. The signed admin surface is disabled because `ADMIN_SIGNING_SECRET` is not configured.

### admin_signature_required

`401`. A signed admin request needs both `X-Admin-Timestamp` and `X-Admin-Signature` headers.

### admin_signature_invalid

`401`. The admin request signature, timestamp or key is invalid, or the timestamp is stale.

### indexer_not_initialized

`409`. The indexer cursor row does not exist yet; start the indexer once before pausing or
resuming it.

## Try again later

### rate_limited

`429`. The request budget is spent. Wait for the number of seconds in `Retry-After`.

### database_unavailable

`503`. The database cannot be reached. Wait for the number of seconds in `Retry-After`.

### maintenance_mode

`503`. The service is in maintenance. Wait for the number of seconds in `Retry-After`.

### stream_full

`503`. This instance already holds its maximum number of open `GET /stream` connections.

### internal_error

`500`. Something failed on the server. The cause is in the log and never in the response; quote
the `X-Request-Id` header when reporting it.

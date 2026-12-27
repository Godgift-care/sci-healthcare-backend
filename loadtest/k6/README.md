# k6 load-test suite

The k6 suite for the main read API (#459). It exercises the same endpoints a
real clinic directory, dashboard or bot sees:

- health and readiness probes
- `/v1/stats`, `/v1/stats/daily`
- `/v1/providers` lists and filters, provider detail, services and availability
- `/v1/services` catalogue and service detail
- `/v1/vouchers` lists and filters, voucher detail
- `/v1/receipts`, `/v1/governance`, `/v1/countries`

Each virtual user samples endpoints by realistic weights (lists and stats are
common; detail pages follow a list; health probes are a small share) and pauses
between requests. Every VU gets its own documentation-range `X-Forwarded-For`
address so a load generator on one machine is not limited to one IP bucket.

## Install k6

k6 is a standalone binary, not an npm dependency:

```sh
# macOS
brew install k6

# Debian/Ubuntu
sudo gpg -k
sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
  --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update && sudo apt-get install k6

# Docker
docker run --rm -i grafana/k6 run - < loadtest/k6/smoke.js
```

See <https://grafana.com/docs/k6/latest/set-up/install-k6/> for Windows and
other platforms.

## Scenarios

Start the API against seeded data (`npm run db:seed`, `npm run dev:api`), then:

```sh
# 1. Smoke — one pass over every endpoint, checks the harness and data
npm run loadtest:k6:smoke

# 2. Mixed — step-up browsing traffic with realistic endpoint weights
npm run loadtest:k6

# 3. Spike — sudden announcement traffic with a constant arrival rate
npm run loadtest:k6:spike

# Against another instance
BASE_URL=https://api.example.com k6 run loadtest/k6/mixed.js

# Use an API key (raises the per-IP rate limit to RATE_LIMIT_KEYED_MAX)
BASE_URL=http://127.0.0.1:8080 API_KEY=your-api-key k6 run loadtest/k6/mixed.js
```

| Script | Executor | Pattern | Defaults |
| --- | --- | --- | --- |
| `smoke.js` | per-VU iterations | calls every target in sequence | 1 VU, 6 iterations |
| `mixed.js` | ramping VUs | quiet baseline -> plateau -> second wave -> cool-down | 20 VUs, 2m plateau |
| `spike.js` | ramping arrival rate | flash announcement: 10% -> peak -> hold -> drop | 120 rps peak, 30 pre-allocated VUs |

## Environment variables

| Variable | Default | What it does |
| --- | --- | --- |
| `BASE_URL` | `http://127.0.0.1:8080` | Target API base URL (without `/v1`) |
| `API_KEY` | unset | Optional `X-API-Key` sent on every request |
| `VUS` | `20` (`mixed`), `1` (`smoke`) | Peak virtual users for `mixed` / `smoke` |
| `DURATION` | `2m` | Plateau duration of `mixed` |
| `PEAK_RPS` | `120` | Peak arrival rate of `spike` |
| `PRE_ALLOCATED_VUS` | `30` | Pre-allocated VUs for `spike` |
| `MAX_VUS` | `300` | Maximum VUs `spike` may scale to |
| `THINK_MIN_SECONDS` / `THINK_MAX_SECONDS` | `0.5` / `2.5` | Pause between requests |

## Thresholds and metrics

Each script fails (non-zero exit) when its thresholds are breached:

- `http_req_failed` rate < 1% (`mixed`) or < 2% (`smoke`, `spike`)
- `http_req_duration` p50/p95/p99 budgets per scenario
- per-endpoint `endpoint_errors` rate and `endpoint_duration` trend, tagged by
  `endpoint` so a regression on one route is visible in the k6 summary
- `dropped_iterations` on the spike scenario, so an overloaded target fails
  instead of silently offering less traffic

On a local SQLite database these are comparative numbers between runs, not
production SLAs. Compare runs against the same seeded dataset and hardware; see
`docs/load-test.md` for the autocannon baseline and performance-regression
check.

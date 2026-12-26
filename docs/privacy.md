# Privacy & Data Disclosure Specification

This document details the data exposed by each API endpoint, the audience permitted to query it, the on-chain origin of the data, and the privacy rationale for public disclosure.

---

## 1. Overview & Privacy Model

The SCI Healthcare backend is a **public, read-only indexer** for the SCI Healthcare care-voucher protocol on Stellar. Optional API keys identify callers for higher rate limits only; they do not grant access or authorization.

- **Audience:** The API is open to anyone on the Internet. An API key is optional and used only for rate-limit identity.
- **On-chain source of truth:** All data exposed by the API is derived from public Soroban smart contract events and ledger state on the Stellar network.
- **No Protected Health Information (PHI) / PII:** The protocol does not record, process, or store patient names, national identity numbers, medical histories, diagnostic notes, or clinical outcomes.
- **Cryptographic Beneficiary Pseudonymity:** Beneficiaries are identified solely by a 32-byte cryptographic commitment (`beneficiaryRef`), typically a SHA-256 hash or salted commitment generated off-chain. The API has no mechanism to resolve a `beneficiaryRef` to an individual's real-world identity.
- **Redaction in Bulk Channels:** High-throughput and export surfaces (such as CSV exports, real-time Server-Sent Events and the Atom activity feed) deliberately omit `beneficiaryRef` to prevent broad correlation attacks. A feed reader polls, caches and syndicates what it is given, so the feed is the one surface where a leaked commitment would be reproduced beyond anyone's control.

---

## 2. Route-by-Route Exposure Specification

| Endpoint | Who Can Query | Data Exposed | On-Chain Source | Read-Model Additions | Privacy Rationale & Impact |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`GET /health`** | Public | Service health status (`ok`), current UTC timestamp | In-memory server state | None | Operational telemetry only; no protocol or user data. |
| **`GET /ready`** | Public | Database readiness, indexer latest/target ledger, sync lag, degraded flags | In-memory state & database cursor | None | System availability check for orchestration and load balancers. |
| **`GET /version`** | Public | Package version, git commit, network name, configured contract IDs | Environment configuration | None | Public contract IDs and build info; already public repository metadata. |
| **`GET /metrics`** | Public | Prometheus request counters, latency histograms, indexer lag gauges, API-key request counts with short hash IDs | In-memory metrics collectors | Aggregations | Operational telemetry; API secrets are never labels, and the endpoint is exempt from rate limiting. |
| **`GET /v1/providers`** | Public | List of registered clinic names, Stellar addresses, countries, operational status, active services | Registry contract `ProviderRegistered`, `ServiceAdded`, `ServiceRemoved` events | Pagination, name search (`q`), country and status filters | Clinics are public legal entities and licensed healthcare providers operating transparently on-chain. |
| **`GET /v1/providers/:address`** | Public | Single provider record: address, name, country, status, catalog of offered services and base prices | Registry contract state | Pre-computed decimal formatting (`priceDisplay`) | Standard public directory information for patient discovery. |
| **`GET /v1/services`** | Public | Catalog of active medical services across all clinics (service codes, labels, prices, clinic counts) | Registry contract service entries | Grouped catalog with min/max/median price calculation | Aggregated market pricing and standardized medical service codes (e.g., Code 101: Outpatient Consult). |
| **`GET /v1/services/:code`** | Public | Specific service code details and active clinic providers offering it | Registry contract service entries | Sorted by price ascending | Enables patients to locate affordable care; clinic pricing is public. |
| **`GET /v1/vouchers`** | Public | Voucher state: numeric ID, funder address, beneficiary hash (`beneficiaryRef`), provider address, service code, amount, status, timestamps | Voucher escrow contract `VoucherCreated`, `VoucherRedeemed`, `VoucherCancelled`, `VoucherExpired` events | Filtering by funder, provider, status, beneficiary hash; cursor pagination | Beneficiary identity is shielded behind a 32-byte hash commitment. Funder and provider are public Stellar accounts. Amounts represent monetary credits. |
| **`GET /v1/vouchers/:id`** | Public | Full voucher record matching the given ID | Voucher escrow contract state | Decimal amount formatting | Direct lookup of a known voucher. Beneficiary remains an unresolvable hash. |
| **`GET /v1/vouchers/:id/events`** | Public | Chronological ledger history for a voucher: event type, ledger sequence, timestamp, transaction hash | Soroban transaction and event log | Indexed chronological timeline | Verifiable audit trail of voucher transitions; mirrors public Stellar ledger. |
| **`GET /v1/vouchers/:id/qr`** | Public | A PNG or SVG QR code encoding the voucher claim URL (`CLAIM_URL_BASE/<id>`) | Voucher ID from the read model | QR code rendered server-side | Carries only the public voucher ID and configured claim-page URL; never includes `beneficiaryRef` or any patient data. |
| **`GET /v1/disputes/:id/timeline`** | Public | Dispute status, reason code, outcome and resolving admin, with the ledger events behind them | Voucher escrow contract events | Indexed chronological timeline | Lets a funder or clinic check how a dispute was handled. Carries no beneficiary reference. |
| **`GET /v1/vouchers/due`** | Public | Unredeemed vouchers nearing expiration (within specified hours) | Voucher escrow contract state | Filtered by `expiresAt <= now + delta` and status `Funded` | Allows clinics and automated keepers to process claims or clawbacks before expiration. |
| **`GET /v1/vouchers.csv`** | Public | Tabular CSV export of voucher history | Database read-model | RFC 4180 CSV serialization | **`beneficiaryRef` is strictly excluded** from CSV exports to prevent offline linkage and mass aggregation. |
| **`GET /v1/stats`** | Public | Protocol aggregates: counts by status (funded, redeemed, cancelled, expired), total disbursed volume | Database aggregate queries | Sums and counts | Pure macroeconomic statistics; no individual records exposed. |
| **`GET /v1/receipts`** | Public | Anonymized care receipts: receipt ID, voucher ID, provider address, clinic name, service code, settled amount, timestamp | Receipt contract `ReceiptMinted` events | Enriched with provider public profile (name, country) | Proof of care delivery. Contains no patient identifier, medical findings, or diagnostic details. |
| **`GET /v1/receipts/:id`** | Public | Single care receipt details | Receipt contract state | Formatted decimal amounts | Verifiable proof-of-redemption for donor reporting and accounting. |
| **`GET /v1/governance/proposals`** | Public | List of DAO governance proposals: proposal ID, title, status, vote weights, deadline | Governance contract `ProposalCreated`, `VoteCast`, `ProposalExecuted` events | Sorting and status filtering | DAO operations and public vote tallies. |
| **`GET /v1/governance/proposals/:id`** | Public | Single governance proposal details and calldata target | Governance contract state | Structured view | Open governance transparent to all DAO stakeholders. |
| **`GET /v1/governance/history`** | Public | Historical admin actions (provider approval/suspension, parameter changes) | Contract admin event logs | Indexed audit trail | Regulatory transparency and protocol governance auditing. |
| **`GET /v1/stream`** | Public | Real-time Server-Sent Events (SSE) for voucher transitions | In-process event bus | Push delivery filtering on voucher ID or provider address | **`beneficiaryRef` is strictly omitted** from SSE payloads. Stream cannot be used to scrape beneficiary commitments. |
| **`GET /v1/feed.xml`** | Public | Atom 1.0 activity feed: at most 20 of the latest settled vouchers (id, clinic name, service label, amount, settlement time) and newly verified clinics, each linking to the JSON route that proves it | Receipt contract `ReceiptMinted` events, Registry contract `ProviderStatusChange` events | Weakest-ETag/`Cache-Control` caching so a polling reader costs one read per window | **`beneficiaryRef` is never selected for this route** — entries are built through the same receipt serialiser `GET /v1/receipts/:id` uses, whose input type excludes it. A test asserts the reference value and the word "beneficiary" appear nowhere in the document. Clinic names are arbitrary on-chain text and are XML-escaped. Asserted in `src/__tests__/feed.test.ts`. |

---

## 3. Privacy Safeguards & Best Practices

1. **Beneficiary Anonymity:**
   Beneficiary references are created off-chain by humanitarian funders and clinics using cryptographic hashing. Even if a third party inspects the database, the commitment reveals no name, age, gender, contact info, or health status.

2. **No Health Record Linkage:**
   Vouchers encode general service codes (e.g., Code 101 for General Consultation) rather than detailed ICD-10 medical diagnoses, prescription records, or lab results. Medical records remain strictly within clinic local systems and are never stored in this backend or on-chain.

3. **Protection Against Bulk Scraping:**
   - Anonymous rate limiting is enforced (`30 req/min` for list routes, `120 req/min` for other routes). Recognized optional API keys receive the configured `RATE_LIMIT_KEYED_MAX` limit; only the first eight characters of each key hash are used as a metric label.
   - Real-time streams, CSV exports and the Atom activity feed scrub sensitive commitment fields.
   - Paging uses bounded cursors (`limit <= 100`) preventing memory denial-of-service.

4. **Auditability Without Surveillance:**
   The design strikes a deliberate balance: donors and auditors can verify that funds were disbursed to legitimate clinics for healthcare services, while patient dignity and medical privacy are unconditionally preserved.

5. **Small-Cell Suppression (`STATS_MIN_CELL`):**
   Aggregate routes that group counts by clinic or country can expose small
   cohorts that re-identify individuals when the count approaches the number
   of people known to have used a particular service. Any cell whose count
   falls below the `STATS_MIN_CELL` threshold (default 5) is replaced with
   `null` and flagged as `suppressed: true` in the response:
   - `GET /countries`: the `clinicCount` for any country with fewer than
     `STATS_MIN_CELL` active clinics is suppressed. Complementary suppression
     also applies: if only one country entry is suppressed and an operator
     knows the total active-clinic count from another source, they could
     recover the hidden value by subtraction. To prevent this, the
     next-smallest revealed entry is also suppressed whenever exactly one
     primary suppression has occurred and three or more entries are present.
   - `GET /stats/funnel?country=` / `?clinic=`: each stage count (funded,
     claimed, attested, settled) is independently suppressed when below the
     threshold. The global (unscoped) aggregate is never suppressed.
     The response includes `suppressed: true` when any count was hidden.
   Set `STATS_MIN_CELL=0` to disable suppression in environments where
   disclosure risk is managed by other means (e.g. authenticated internal
   dashboards).

6. **Request Log Redaction:**
   `GET /vouchers` and `GET /receipts` take `beneficiaryRef` as a query filter, and the HTTP server logs the request URL of every request. Logs are retained longer and shared more widely than the database, and a reference links one patient's visits together, so the Fastify request serializer masks the parameter to `beneficiaryRef=%5Bredacted%5D` before any log line is written (`src/lib/log-redaction.ts`, wired through `withRedactedLogging` in `src/app.ts`). The filter's presence stays visible for operators; the reference itself never is. Error log lines carry the failure reason only — validation messages name the failing parameter and never echo its value. Asserted in `src/__tests__/log-redaction.test.ts`.

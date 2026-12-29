# Database schema

Entity-relationship diagrams of the indexer database: every table in
[`prisma/schema.prisma`](../prisma/schema.prisma), its columns, and how the
tables point at each other. Column-by-column meanings, types and the contract
events that write each one are in the
[data dictionary](data-dictionary.md); this page is the map.

The database is a read model built from on-chain events. Every row can be
rebuilt by replaying the ledger, and nothing is stored that is not already
public on chain.

## Reading the diagrams

- **Solid lines** are relations Prisma declares with `@relation`, which are
  foreign keys on the database: `Deployment` to the rows created under it, and
  `Provider` to its `Service` and `Voucher` rows. The label is the foreign-key
  column.
- **Dotted lines** are references with **no** database constraint, labelled
  `(not enforced)`. The indexer projects events in ledger order and a receipt,
  an event-log row or a sponsor match can arrive before the row it names, so
  these links are checked by `verifyReferentialIntegrity()`
  (`src/lib/referential-integrity.ts`) and by reconciliation instead of by a
  foreign key.
- `PK` is the primary key, `FK` a column that names another table's key
  (enforced or not), `UK` a single-column unique key, and `"nullable"` marks
  an optional column. Composite keys (`Service` is unique on
  `providerAddress, code`) are in the data dictionary.
- Crow's-foot ends read as usual: `||` exactly one, `|o` zero or one, `o{`
  zero or more.
- A table that belongs in more than one diagram, such as `Voucher`, is drawn
  with its columns the first time and by name alone afterwards, so its
  relations show everywhere without the column list repeating.

## Keeping this page current

The diagrams below are generated from the schema; do not edit them by hand.
After changing `prisma/schema.prisma`, run:

```bash
npm run docs:er
```

`src/__tests__/database-schema-docs.test.ts` regenerates the diagrams and
fails when this page and the schema disagree, and fails when a new table is not
placed in a diagram group (`ER_GROUPS` in `src/lib/er-diagram.ts`) or a new
unconstrained reference is not listed in `LOGICAL_REFERENCES` beside it.

## Diagrams

<!-- BEGIN GENERATED ER DIAGRAMS: npm run docs:er -->

### Core read model

```mermaid
erDiagram
  Deployment |o--o{ Provider : "deploymentId"
  Provider ||--o{ Service : "providerAddress"
  Provider ||--o{ Voucher : "providerAddress"
  Deployment |o--o{ Voucher : "deploymentId"
  Deployment |o--o{ Receipt : "deploymentId"
  Attester |o..o{ Voucher : "attestedBy (not enforced)"
  Voucher |o..o| Receipt : "voucherId (not enforced)"
  Provider |o..o{ Receipt : "providerAddress (not enforced)"
  Deployment {
    Int id PK
    String type
    String contractId UK
    Int fromLedger
    Int toLedger "nullable"
    DateTime createdAt
  }
  Provider {
    String address PK
    String name
    String country
    String status
    Int statusReason "nullable"
    DateTime registeredAt
    DateTime updatedAt
    String metadataUri "nullable"
    String metadata "nullable"
    DateTime metadataFetchedAt "nullable"
    String metadataStatus "nullable"
    String metadataError "nullable"
    String metadataEtag "nullable"
    Int capacity "nullable"
    Int deploymentId FK "nullable"
  }
  Service {
    String id PK
    Int code
    String label
    String description "nullable"
    String price
    Boolean active
    Boolean available
    String upcomingPrice "nullable"
    DateTime upcomingFrom "nullable"
    String providerAddress FK
  }
  Voucher {
    String id PK
    String memo "nullable"
    BigInt seq "nullable"
    String funder
    String beneficiaryRef
    Int serviceCode
    String amount
    String amountKey
    String status
    DateTime createdAt
    DateTime expiresAt
    DateTime claimedAt "nullable"
    Boolean claimedWithProof "nullable"
    DateTime attestedAt "nullable"
    String attestedBy FK "nullable"
    DateTime disputeDeadline "nullable"
    Int disputeWindowSecs "nullable"
    String presenceCommitment "nullable"
    Int disputeReason "nullable"
    DateTime disputeResolvedAt "nullable"
    String disputeResolvedBy "nullable"
    String disputeOutcome "nullable"
    String settledNet "nullable"
    String settledFee "nullable"
    DateTime refundedAt "nullable"
    DateTime updatedAt
    String providerAddress FK
    Int deploymentId FK "nullable"
  }
  Receipt {
    String voucherId PK, FK
    String beneficiaryRef
    String providerAddress FK
    Int serviceCode
    String amount
    DateTime settledAt
    Int deploymentId FK "nullable"
  }
  Attester {
    String address PK
    Boolean active
    DateTime addedAt
    DateTime removedAt "nullable"
    DateTime updatedAt
  }
```

### History and event log

```mermaid
erDiagram
  Provider ||--o{ Voucher : "providerAddress"
  Voucher |o..o{ ContractEvent : "voucherId (not enforced)"
  Voucher |o..o{ ContractEventArchive : "voucherId (not enforced)"
  Provider |o..o{ ProviderStatusChange : "providerAddress (not enforced)"
  Provider |o..o{ ServicePriceChange : "providerAddress (not enforced)"
  Provider |o..o{ ProviderRating : "providerAddress (not enforced)"
  Voucher |o..o{ ProviderRating : "voucherId (not enforced)"
  ContractEvent {
    String id PK
    String contractId
    String contract
    String name
    Int ledger
    String txHash
    DateTime closedAt
    String voucherId FK "nullable"
    String data
  }
  ContractEventArchive {
    String id PK
    String contractId
    String contract
    String name
    Int ledger
    String txHash
    DateTime closedAt
    String voucherId FK "nullable"
    String data
  }
  ProviderStatusChange {
    String id PK
    String providerAddress FK
    String status
    Int reasonCode "nullable"
    Int ledger
    DateTime changedAt
  }
  ServicePriceChange {
    String id PK
    String providerAddress FK
    Int code
    String price
    Int ledger
    DateTime changedAt
  }
  ProviderRating {
    String id PK
    String providerAddress FK
    String voucherId FK "nullable"
    Int rating
    String comment "nullable"
    DateTime ratedAt
  }
  GovernanceEvent {
    String id PK
    String contractId
    String contract
    String kind
    String admin
    String pendingAdmin "nullable"
    Int ledger
    DateTime occurredAt
  }
```

### Matching-funding desk

```mermaid
erDiagram
  Sponsor |o..o{ SponsorBudgetEvent : "sponsorAddress (not enforced)"
  Sponsor |o..o{ SponsorMatch : "sponsorAddress (not enforced)"
  Voucher |o..o| SponsorMatch : "originalVoucherId (not enforced)"
  Voucher |o..o| SponsorMatch : "matchedVoucherId (not enforced)"
  Sponsor {
    String address PK
    String available "nullable"
    Int matchBps "nullable"
    String capPerVoucher "nullable"
    String minVoucherAmount "nullable"
    String minVoucherAgeSecs "nullable"
    DateTime rulesAt "nullable"
    DateTime lastMovementAt "nullable"
    DateTime firstSeenAt
    DateTime updatedAt
  }
  SponsorBudgetEvent {
    String id PK
    String sponsorAddress FK
    String kind
    String amount
    String available
    Int ledger
    DateTime occurredAt
  }
  SponsorMatch {
    String matchedVoucherId PK, FK
    String originalVoucherId FK, UK
    String sponsorAddress FK
    String providerAddress
    Int serviceCode
    String amount
    String status
    DateTime matchedAt
    DateTime settledAt "nullable"
    DateTime refundedAt "nullable"
  }
```

### Indexer operations and delivery

```mermaid
erDiagram
  Voucher |o..o| ReconcileMismatch : "voucherId (not enforced)"
  Voucher |o..o{ WebhookDelivery : "voucherId (not enforced)"
  IndexerState {
    Int id PK
    Int lastLedger
    DateTime updatedAt
    Boolean paused
    String leaseOwner "nullable"
    DateTime leaseExpiresAt "nullable"
    Boolean gap
    Int gapOldestLedger "nullable"
    Int gapCursorLedger "nullable"
  }
  FailedEvent {
    String id PK
    String name
    Int ledger
    String raw
    String error
    Int attempts
    DateTime firstSeen
    DateTime lastSeen
    DateTime resolvedAt "nullable"
  }
  ContractUpgrade {
    String id PK
    String contractId
    String contract
    String kind
    String eventName "nullable"
    String wasmHash "nullable"
    Int ledger
    String txHash
    String status
    DateTime detectedAt
    DateTime migratedAt "nullable"
    Int replayedEvents
  }
  UnhandledEvent {
    String id PK
    String contractId
    String name
    Int ledger
    String raw
    DateTime firstSeen
    DateTime replayedAt "nullable"
  }
  ReconcileMismatch {
    String voucherId PK, FK
    String kind
    String fields
    Int runs
    DateTime firstSeen
    DateTime lastSeen
  }
  WebhookDelivery {
    String id PK
    String url
    String event
    String voucherId FK "nullable"
    String status "nullable"
    String provider "nullable"
    Int serviceCode "nullable"
    String txHash "nullable"
    Int ledger
    String payload
    Int attempts
    DateTime nextAttemptAt
    DateTime deliveredAt "nullable"
    DateTime abandonedAt "nullable"
    String lastError "nullable"
    Int latencyMs "nullable"
    Int statusCode "nullable"
    DateTime createdAt
  }
  WebhookSubscription {
    String id PK
    String url UK
    String secret "nullable"
    String events "nullable"
    String provider "nullable"
    Boolean active
    DateTime createdAt
    DateTime updatedAt
  }
  DailyStat {
    String date PK
    Int fundedCount
    String fundedAmount
    Int settledCount
    String settledAmount
    Int refundedCount
    String refundedAmount
    DateTime updatedAt
  }
  FaucetDrip {
    String id PK
    String wallet
    String amount
    Int ledger
    DateTime drippedAt
  }
  FeatureFlag {
    String key PK
    Boolean enabled
    Int rolloutPercentage
    String description "nullable"
    DateTime createdAt
    DateTime updatedAt
  }
  DeadLetterEvent {
    String id PK
    String name
    Int ledger
    String raw
    String error
    Int attempts
    DateTime firstSeen
    DateTime lastSeen
    DateTime deadLetteredAt
    DateTime resolvedAt "nullable"
  }
  BackfillJob {
    Int id PK
    Int fromLedger
    Int toLedger
    String reason
    String status
    Int attempts
    String lastError "nullable"
    DateTime createdAt
    DateTime updatedAt
    DateTime completedAt "nullable"
  }
```

### Audit trails

```mermaid
erDiagram
  AdminAuditLog {
    String id PK
    String action
    String actor "nullable"
    String target "nullable"
    String details
    Int ledger "nullable"
    String txHash "nullable"
    DateTime occurredAt
    DateTime createdAt
  }
  AuditLog {
    Int id PK
    String action
    String actor
    String target "nullable"
    String details "nullable"
    DateTime createdAt
  }
```

<!-- END GENERATED ER DIAGRAMS -->

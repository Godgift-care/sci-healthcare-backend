import { buildSchema } from 'graphql';

/**
 * The GraphQL schema (#430).
 *
 * It mirrors the read routes rather than inventing a second model: a field
 * here means the same thing as the REST field of that name, amounts stay
 * base-unit decimal strings, and timestamps stay ISO 8601 strings. The point
 * of the layer is that a dashboard can ask for a voucher and its clinic and
 * its receipt in one round trip instead of three.
 *
 * Two deliberate omissions:
 *
 * - There is no mutation type. The service is read-only and holds no keys;
 *   every state change is a signed transaction built in the user's wallet.
 *   A schema with no mutations cannot accidentally become a write path.
 * - `beneficiaryRef` is only on `Voucher` where REST already serves it, and
 *   never on the nested receipt, matching `?include=receipt` (#167).
 */
export const GRAPHQL_SDL = /* GraphQL */ `
  "A clinic summary, as embedded on a voucher."
  type ClinicSummary {
    address: String!
    name: String
    country: String
  }

  type MatchedFunding {
    "Amount the matching desk put against the voucher, in base units."
    amount: String!
    "The same amount as a 7-decimal display string."
    amountDisplay: String!
    matchedBy: String
    status: String
    at: String
  }

  type Receipt {
    voucherId: ID!
    providerAddress: String!
    provider: ClinicSummary!
    serviceCode: Int!
    serviceLabel: String
    amount: String!
    amountDisplay: String!
    settledAt: String!
  }

  enum VoucherStatus {
    Funded
    Claimed
    Attested
    Settled
    Disputed
    Refunded
  }

  enum VoucherSort {
    createdAt
    expiresAt
    amount
  }

  enum SortOrder {
    asc
    desc
  }

  type Voucher {
    id: ID!
    funder: String!
    beneficiaryRef: String!
    provider: ClinicSummary
    serviceCode: Int!
    serviceLabel: String
    amount: String!
    amountDisplay: String!
    matched: MatchedFunding
    status: VoucherStatus!
    createdAt: String!
    expiresAt: String!
    claimedAt: String
    claimedWithProof: Boolean
    attestedAt: String
    attestedBy: String
    disputeDeadline: String
    disputeWindowSecs: Int
    presenceCommitment: String
    disputeReason: Int
    disputeResolvedAt: String
    disputeResolvedBy: String
    disputeOutcome: String
    settledNet: String
    settledFee: String
    "When the contract will accept a refund, or null if it never will."
    refundableAt: String
    isSettleable: Boolean!
    isRefundable: Boolean!
    "The care receipt, when the caller asked for it."
    receipt: Receipt
  }

  type VoucherPage {
    "Total matching vouchers. Counted with the same filters as the page."
    total: Int!
    limit: Int!
    offset: Int!
    vouchers: [Voucher!]!
  }

  enum ProviderStatus {
    Pending
    Active
    Suspended
    Retired
  }

  type ProviderService {
    code: Int!
    label: String!
    price: String!
    priceDisplay: String!
    active: Boolean!
    upcomingPrice: String
    upcomingFrom: String
  }

  type Provider {
    address: ID!
    name: String!
    country: String!
    status: ProviderStatus!
    statusReason: Int
    registeredAt: String!
    "The cached off-chain document as JSON text, or null when none is cached."
    metadata: String
    metadataStatus: String
    metadataError: String
    capacity: Int
    openVouchers: Int!
    services: [ProviderService!]!
  }

  type ProviderPage {
    total: Int!
    limit: Int!
    offset: Int!
    providers: [Provider!]!
  }

  type ReceiptPage {
    total: Int!
    limit: Int!
    offset: Int!
    receipts: [Receipt!]!
  }

  type Deployment {
    type: String!
    contractId: ID!
    fromLedger: Int!
    "Null while this deployment is the active one."
    toLedger: Int
  }

  type Query {
    "One voucher, or null when the read model does not have that id."
    voucher(id: ID!, includeReceipt: Boolean = false, includeProvider: Boolean = false): Voucher

    """
    A page of vouchers. At least one filter is required, as on GET /vouchers:
    an unfiltered firehose of care-state transitions is not offered.
    """
    vouchers(
      funder: String
      provider: String
      beneficiaryRef: String
      status: [VoucherStatus!]
      createdFrom: String
      createdTo: String
      minAmount: String
      maxAmount: String
      sort: VoucherSort = createdAt
      order: SortOrder = desc
      limit: Int = 20
      offset: Int = 0
    ): VoucherPage!

    "Many vouchers by id, in the order given. A missing id answers null."
    vouchersByIds(ids: [ID!]!): [Voucher]!

    "One clinic with its whole service catalogue, or null when unknown."
    provider(address: ID!): Provider

    providers(
      country: String
      status: ProviderStatus
      q: String
      limit: Int = 20
      offset: Int = 0
    ): ProviderPage!

    receipt(voucherId: ID!): Receipt

    "Settled receipts for one clinic, newest first."
    receipts(
      provider: String!
      from: String
      to: String
      limit: Int = 20
      offset: Int = 0
    ): ReceiptPage!

    "Configured and historical contract deployments."
    deployments: [Deployment!]!
  }
`;

export const schema = buildSchema(GRAPHQL_SDL);

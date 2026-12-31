import { type IncomingMessage, request } from 'node:http';
import { readFile } from 'node:fs/promises';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { CONTRACTS } from '../env.js';
import {
  ADMIN_SIGNATURE_HEADER,
  ADMIN_TIMESTAMP_HEADER,
  signAdminRequest,
} from '../lib/admin-signature.js';
import { publishVoucherSignals } from '../lib/event-bus.js';
import { resetStatsCache } from '../routes/health.js';
import { server } from '../stellar/client.js';

/**
 * #485: version-controlled payload snapshots for every public endpoint.
 *
 * One deterministic fixture is written before the suite and every documented
 * GET endpoint is called once. A change to any response field, error envelope
 * or serialised value shows up as a diff in `snapshots/api-response-payloads.json`.
 * Update the file on purpose with `npx vitest run src/__tests__/api-response-snapshots.test.ts -u`.
 *
 * `/openapi.json` is deliberately not duplicated here: `openapi-contract.test.ts`
 * already compares the live response to the committed `openapi.json` file.
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const SECOND_CLINIC = 'GDRHSGBLCHN4DNXQMIHWR3XJH4JM4ZNEIZGURNG42KSQVYULDW3PQH3I';
const PENDING_CLINIC = 'GBWBYKGC5OCRELVP5WHAKEMBSZMNUY3HOKVSYBQGLFNWWQHNH2SD53FZ';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const ADMIN = 'A'.repeat(56);
const NEW_ADMIN = 'B'.repeat(56);
const ATTESTER = 'GATTESTER'.padEnd(56, 'A');
const FORMER_ATTESTER = 'GFORMER'.padEnd(56, 'B');
const SPONSOR_A = 'GDFEKR6EXP5WZERLLVT7FE5ZT7W7VRMG63ZBW2DXIXYNXISXJBSXEMWO';
const SPONSOR_B = 'GCSMG45VZYIB7UEYBHPRAUIAFB7AVCCUET33EC74Y6CSRFANXC47PP2A';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';
const OTHER_REF = 'a'.repeat(64);
const TX_HASH = 'e'.repeat(64);
const ADMIN_SIGNING_SECRET = 'test-admin-signing-secret-0123456789';

const REGISTRY = CONTRACTS.find((c) => c.contract === 'registry')!.contractId;
const VOUCHER = CONTRACTS.find((c) => c.contract === 'voucher')!.contractId;
const RECEIPT = CONTRACTS.find((c) => c.contract === 'receipt')!.contractId;

const NOW = new Date('2026-10-15T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const hoursAgo = (hours: number) => new Date(NOW.getTime() - hours * HOUR);
const hoursAhead = (hours: number) => new Date(NOW.getTime() + hours * HOUR);

const STREAM_SIGNAL = {
  id: 'signal-1',
  type: 'voucher_settled',
  voucherId: '1',
  providerAddress: CLINIC,
  status: 'Settled',
  ledger: 170,
  txHash: 'f'.repeat(64),
  at: hoursAgo(1).toISOString(),
};

type SnapshotEntry = {
  request: string;
  status: number;
  contentType: string;
  body: unknown;
};

let app: FastifyInstance;
let testClientId = 0;
let previousRenderCommit: string | undefined;
let previousGitCommit: string | undefined;

function nextTestClientIp(): string {
  const id = ++testClientId;
  return `10.43.${(id >>> 8) & 255}.${id & 255}`;
}

/**
 * Remove anything another test file (or a previous run) may have left behind.
 * Children go first so foreign keys on Postgres are satisfied too.
 */
async function clearDatabase(): Promise<void> {
  await prisma.contractEvent.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.deployment.deleteMany();
  await prisma.governanceEvent.deleteMany();
  await prisma.providerStatusChange.deleteMany();
  await prisma.servicePriceChange.deleteMany();
  await prisma.attester.deleteMany();
  await prisma.sponsorMatch.deleteMany();
  await prisma.sponsorBudgetEvent.deleteMany();
  await prisma.sponsor.deleteMany();
  await prisma.faucetDrip.deleteMany();
  await prisma.dailyStat.deleteMany();
  await prisma.failedEvent.deleteMany();
  await prisma.reconcileMismatch.deleteMany();
  await prisma.webhookDelivery.deleteMany();
  await prisma.webhookSubscription.deleteMany();
  await prisma.indexerState.deleteMany();
}

async function seedFixture(): Promise<void> {
  await prisma.deployment.createMany({
    data: [
      {
        id: 1,
        type: 'registry',
        contractId: REGISTRY,
        fromLedger: 1,
        toLedger: null,
        createdAt: hoursAgo(2000),
      },
      {
        id: 2,
        type: 'voucher',
        contractId: VOUCHER,
        fromLedger: 1,
        toLedger: null,
        createdAt: hoursAgo(2000),
      },
      {
        id: 3,
        type: 'receipt',
        contractId: RECEIPT,
        fromLedger: 1,
        toLedger: null,
        createdAt: hoursAgo(2000),
      },
    ],
  });

  await prisma.provider.createMany({
    data: [
      {
        address: CLINIC,
        name: 'Ikeja General Clinic',
        country: 'NG',
        status: 'Active',
        statusReason: 0,
        registeredAt: hoursAgo(1440),
        updatedAt: hoursAgo(1),
        metadataUri: 'https://clinic.example.test/metadata.json',
        metadata: JSON.stringify({
          name: 'Ikeja General Clinic',
          address: '12 Allen Avenue, Lagos',
          phone: '+234-800-000-0000',
          languages: ['en'],
        }),
        metadataFetchedAt: hoursAgo(100),
        metadataStatus: 'ok',
        metadataError: null,
        metadataEtag: '"v1"',
        capacity: 5,
        deploymentId: 1,
      },
      {
        address: SECOND_CLINIC,
        name: 'Nairobi Community Health Centre',
        country: 'KE',
        status: 'Active',
        statusReason: 0,
        registeredAt: hoursAgo(1300),
        updatedAt: hoursAgo(1),
        metadataUri: 'https://clinic.example.test/nairobi.json',
        metadata: null,
        metadataFetchedAt: hoursAgo(50),
        metadataStatus: 'failed',
        metadataError: 'timeout',
        metadataEtag: null,
        capacity: 0,
        deploymentId: 1,
      },
      {
        address: PENDING_CLINIC,
        name: 'Pending Clinic',
        country: 'GH',
        status: 'Pending',
        statusReason: 1,
        registeredAt: hoursAgo(100),
        updatedAt: hoursAgo(1),
        metadataUri: null,
        metadata: null,
        metadataFetchedAt: null,
        metadataStatus: null,
        metadataError: null,
        metadataEtag: null,
        capacity: null,
        deploymentId: 1,
      },
    ],
  });

  await prisma.service.createMany({
    data: [
      {
        id: `${CLINIC}:101`,
        providerAddress: CLINIC,
        code: 101,
        label: 'Outpatient consult',
        price: '30000000',
        active: true,
        available: true,
        upcomingPrice: '35000000',
        upcomingFrom: new Date('2026-12-01T00:00:00.000Z'),
      },
      {
        id: `${CLINIC}:202`,
        providerAddress: CLINIC,
        code: 202,
        label: 'Malaria rapid test',
        price: '10000000',
        active: true,
        available: true,
      },
      {
        id: `${CLINIC}:303`,
        providerAddress: CLINIC,
        code: 303,
        label: 'Antenatal visit',
        price: '50000000',
        active: false,
        available: false,
      },
      {
        id: `${SECOND_CLINIC}:101`,
        providerAddress: SECOND_CLINIC,
        code: 101,
        label: 'General consultation',
        price: '40000000',
        active: true,
        available: true,
      },
      {
        id: `${SECOND_CLINIC}:202`,
        providerAddress: SECOND_CLINIC,
        code: 202,
        label: 'Malaria rapid test',
        price: '15000000',
        active: true,
        available: true,
      },
      {
        id: `${SECOND_CLINIC}:404`,
        providerAddress: SECOND_CLINIC,
        code: 404,
        label: 'Dental cleaning',
        price: '20000000',
        active: true,
        available: true,
      },
    ],
  });

  await prisma.voucher.createMany({
    data: [
      {
        id: '1',
        seq: 1n,
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '30000000',
        status: 'Settled',
        createdAt: hoursAgo(240),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAhead(480),
        claimedAt: hoursAgo(220),
        claimedWithProof: false,
        attestedAt: hoursAgo(200),
        attestedBy: ATTESTER,
        disputeDeadline: hoursAgo(196),
        disputeWindowSecs: 604800,
        settledNet: '29700000',
        settledFee: '300000',
        deploymentId: 2,
      },
      {
        id: '2',
        seq: 2n,
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 202,
        amount: '10000000',
        status: 'Funded',
        createdAt: hoursAgo(960),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAgo(24),
        deploymentId: 2,
      },
      {
        id: '3',
        seq: 3n,
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 303,
        amount: '50000000',
        status: 'Claimed',
        createdAt: hoursAgo(744),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAgo(24),
        claimedAt: hoursAgo(12),
        claimedWithProof: true,
        presenceCommitment: 'c'.repeat(64),
        deploymentId: 2,
      },
      {
        id: '4',
        seq: 4n,
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '30000000',
        status: 'Attested',
        createdAt: hoursAgo(120),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAhead(600),
        claimedAt: hoursAgo(100),
        claimedWithProof: false,
        attestedAt: hoursAgo(96),
        attestedBy: ATTESTER,
        disputeDeadline: hoursAgo(1),
        deploymentId: 2,
      },
      {
        id: '5',
        seq: 5n,
        funder: FUNDER,
        beneficiaryRef: OTHER_REF,
        providerAddress: CLINIC,
        serviceCode: 999,
        amount: '30000000',
        status: 'Disputed',
        createdAt: hoursAgo(48),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAhead(672),
        claimedAt: hoursAgo(40),
        attestedAt: hoursAgo(30),
        attestedBy: ATTESTER,
        disputeReason: 2,
        disputeResolvedAt: hoursAgo(20),
        disputeResolvedBy: ADMIN,
        disputeOutcome: 'Provider',
        deploymentId: 2,
      },
      {
        id: '6',
        seq: 6n,
        funder: SPONSOR_A,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 202,
        amount: '15000000',
        status: 'Settled',
        createdAt: hoursAgo(72),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAhead(408),
        claimedAt: hoursAgo(60),
        claimedWithProof: false,
        attestedAt: hoursAgo(50),
        attestedBy: ATTESTER,
        disputeDeadline: hoursAgo(40),
        settledNet: '14850000',
        settledFee: '150000',
        deploymentId: 2,
      },
      {
        id: '7',
        seq: 7n,
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 202,
        amount: '10000000',
        status: 'Refunded',
        createdAt: hoursAgo(120),
        updatedAt: hoursAgo(1),
        expiresAt: hoursAhead(48),
        refundedAt: hoursAgo(72),
        deploymentId: 2,
      },
    ],
  });

  await prisma.receipt.createMany({
    data: [
      {
        voucherId: '1',
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '30000000',
        settledAt: hoursAgo(190),
        deploymentId: 3,
      },
      {
        voucherId: '6',
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 202,
        amount: '15000000',
        settledAt: hoursAgo(10),
        deploymentId: 3,
      },
    ],
  });

  await prisma.governanceEvent.createMany({
    data: [
      {
        id: 'gov-1',
        contractId: REGISTRY,
        contract: 'registry',
        kind: 'Proposed',
        admin: ADMIN,
        pendingAdmin: NEW_ADMIN,
        ledger: 10,
        occurredAt: hoursAgo(720),
      },
      {
        id: 'gov-2',
        contractId: REGISTRY,
        contract: 'registry',
        kind: 'Changed',
        admin: NEW_ADMIN,
        pendingAdmin: null,
        ledger: 12,
        occurredAt: hoursAgo(700),
      },
      {
        id: 'gov-3',
        contractId: VOUCHER,
        contract: 'voucher',
        kind: 'Proposed',
        admin: ADMIN,
        pendingAdmin: NEW_ADMIN,
        ledger: 14,
        occurredAt: hoursAgo(680),
      },
    ],
  });

  await prisma.providerStatusChange.createMany({
    data: [
      {
        id: 'st-1',
        providerAddress: CLINIC,
        status: 'Active',
        reasonCode: 0,
        ledger: 10,
        changedAt: hoursAgo(1440),
      },
      {
        id: 'st-2',
        providerAddress: CLINIC,
        status: 'Suspended',
        reasonCode: 3,
        ledger: 12,
        changedAt: hoursAgo(720),
      },
      {
        id: 'st-3',
        providerAddress: CLINIC,
        status: 'Active',
        reasonCode: 0,
        ledger: 14,
        changedAt: hoursAgo(240),
      },
      {
        id: 'st-4',
        providerAddress: SECOND_CLINIC,
        status: 'Active',
        reasonCode: 0,
        ledger: 11,
        changedAt: hoursAgo(800),
      },
    ],
  });

  await prisma.servicePriceChange.createMany({
    data: [
      {
        id: 'sp-1',
        providerAddress: CLINIC,
        code: 101,
        price: '28000000',
        ledger: 10,
        changedAt: hoursAgo(480),
      },
      {
        id: 'sp-2',
        providerAddress: CLINIC,
        code: 101,
        price: '30000000',
        ledger: 12,
        changedAt: hoursAgo(240),
      },
    ],
  });

  await prisma.attester.createMany({
    data: [
      { address: ATTESTER, active: true, addedAt: hoursAgo(960) },
      {
        address: FORMER_ATTESTER,
        active: false,
        addedAt: hoursAgo(936),
        removedAt: hoursAgo(720),
      },
    ],
  });

  await prisma.contractEvent.createMany({
    data: [
      {
        id: 'ce-2',
        contractId: VOUCHER,
        contract: 'voucher',
        name: 'voucher_settled',
        ledger: 22,
        txHash: 'f'.repeat(64),
        closedAt: hoursAgo(190),
        voucherId: '1',
        data: JSON.stringify({ voucher_id: '1', net: '29700000', fee: '300000' }),
      },
      {
        id: 'ce-1',
        contractId: VOUCHER,
        contract: 'voucher',
        name: 'voucher_created',
        ledger: 20,
        txHash: TX_HASH,
        closedAt: hoursAgo(240),
        voucherId: '1',
        data: JSON.stringify({ voucher_id: '1', amount: '30000000' }),
      },
      {
        id: 'ce-3',
        contractId: VOUCHER,
        contract: 'voucher',
        name: 'voucher_created',
        ledger: 30,
        txHash: 'a'.repeat(64),
        closedAt: hoursAgo(72),
        voucherId: '6',
        data: JSON.stringify({ voucher_id: '6', amount: '15000000' }),
      },
      {
        id: 'ce-4',
        contractId: VOUCHER,
        contract: 'voucher',
        name: 'voucher_settled',
        ledger: 32,
        txHash: 'b'.repeat(64),
        closedAt: hoursAgo(10),
        voucherId: '6',
        data: JSON.stringify({ voucher_id: '6', net: '14850000', fee: '150000' }),
      },
      ...(
        [
          ['ce-5', 'voucher_attested', 40, 30, { attester: ATTESTER }],
          ['ce-6', 'voucher_disputed', 42, 25, { funder: FUNDER, reason_code: 2 }],
          ['ce-7', 'dispute_resolved', 44, 20, { admin: ADMIN, refunded_funder: false }],
        ] as const
      ).map(([id, name, ledger, hours, data]) => ({
        id,
        contractId: VOUCHER,
        contract: 'voucher',
        name,
        ledger,
        txHash: '9'.repeat(64),
        closedAt: hoursAgo(hours),
        voucherId: '5',
        data: JSON.stringify({ voucher_id: '5', ...data }),
      })),
      {
        id: 'ce-reg',
        contractId: REGISTRY,
        contract: 'registry',
        name: 'provider_registered',
        ledger: 19,
        txHash: 'd'.repeat(64),
        closedAt: hoursAgo(1440),
        voucherId: null,
        data: '{}',
      },
    ],
  });

  await prisma.sponsor.createMany({
    data: [
      {
        address: SPONSOR_A,
        available: '75000000',
        matchBps: 20000,
        capPerVoucher: '6000000',
        minVoucherAmount: '1000000',
        minVoucherAgeSecs: '3600',
        rulesAt: hoursAgo(720),
        lastMovementAt: hoursAgo(700),
        firstSeenAt: hoursAgo(730),
      },
      {
        address: SPONSOR_B,
        available: null,
        firstSeenAt: hoursAgo(600),
      },
    ],
  });

  await prisma.sponsorBudgetEvent.createMany({
    data: [
      {
        id: 'budget_deposited-10',
        sponsorAddress: SPONSOR_A,
        kind: 'Deposited',
        amount: '100000000',
        available: '100000000',
        ledger: 10,
        occurredAt: hoursAgo(710),
      },
      {
        id: 'budget_withdrawn-11',
        sponsorAddress: SPONSOR_A,
        kind: 'Withdrawn',
        amount: '25000000',
        available: '75000000',
        ledger: 11,
        occurredAt: hoursAgo(700),
      },
    ],
  });

  await prisma.sponsorMatch.create({
    data: {
      matchedVoucherId: '6',
      originalVoucherId: '1',
      sponsorAddress: SPONSOR_A,
      providerAddress: CLINIC,
      serviceCode: 101,
      amount: '6000000',
      status: 'Settled',
      matchedAt: hoursAgo(72),
      settledAt: hoursAgo(10),
    },
  });

  await prisma.faucetDrip.createMany({
    data: [
      {
        id: 'drip-1',
        wallet: FUNDER,
        amount: '100000000',
        ledger: 10,
        drippedAt: hoursAgo(500),
      },
      {
        id: 'drip-2',
        wallet: CLINIC,
        amount: '100000000',
        ledger: 11,
        drippedAt: hoursAgo(400),
      },
    ],
  });

  await prisma.dailyStat.createMany({
    data: [
      {
        date: '2026-10-08',
        fundedCount: 2,
        fundedAmount: '35000000',
        settledCount: 1,
        settledAmount: '15000000',
        refundedCount: 0,
        refundedAmount: '0',
      },
      {
        date: '2026-10-10',
        fundedCount: 1,
        fundedAmount: '30000000',
        settledCount: 0,
        settledAmount: '0',
        refundedCount: 0,
        refundedAmount: '0',
      },
      {
        date: '2026-10-15',
        fundedCount: 0,
        fundedAmount: '0',
        settledCount: 2,
        settledAmount: '45000000',
        refundedCount: 1,
        refundedAmount: '10000000',
      },
    ],
  });

  await prisma.webhookSubscription.create({
    data: {
      id: 'sub-1',
      url: 'https://clinic.example/hook',
      secret: 'snapshot-webhook-secret-0123456789',
      events: '["voucher_settled"]',
      provider: CLINIC,
      active: true,
      createdAt: hoursAgo(96),
      updatedAt: hoursAgo(96),
    },
  });

  await prisma.indexerState.create({
    data: {
      id: 1,
      lastLedger: 150,
      updatedAt: hoursAgo(1),
      paused: false,
      gap: false,
    },
  });
}

function normaliseMetrics(text: string): string {
  // Sample values, Node.js/process collector numbers and high-cardinality
  // route buckets change on every run (and metrics tests cover them directly).
  // Pinning the exposed metric families and their HELP/TYPE metadata keeps
  // this endpoint stable while still detecting accidental renames or removals.
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        (line.startsWith('# HELP ') || line.startsWith('# TYPE ')) &&
        !/^(# (?:HELP|TYPE) )(?:nodejs_|process_)/.test(line),
    );
  return [...new Set(lines)].sort().join('\n') + '\n';
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  headers?: Record<string, string>;
  payload?: string | Record<string, unknown>;
  expectedStatus?: number;
};

/** Signed headers for the fixed admin timestamp; `NOW` is frozen by fake timers. */
const ADMIN_TIMESTAMP = String(Math.floor(NOW.getTime() / 1000));
const ADMIN_BODY = '{}';
const ADMIN_REQUEST_OPTIONS: RequestOptions = {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    [ADMIN_TIMESTAMP_HEADER]: ADMIN_TIMESTAMP,
    [ADMIN_SIGNATURE_HEADER]: signAdminRequest(ADMIN_BODY, ADMIN_SIGNING_SECRET, ADMIN_TIMESTAMP),
  },
  payload: ADMIN_BODY,
};

/** One read that succeeds and one the batch refuses, each in its own slot. */
const BATCH_REQUEST_OPTIONS: RequestOptions = {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  payload: JSON.stringify({ requests: [{ path: '/v1/vouchers/1' }, { path: '/v1/metrics' }] }),
};

/** Endpoint key -> request URL. Path parameters use one fixed fixture row. */
const REQUESTS: ReadonlyArray<readonly [string, string, RequestOptions?]> = [
  ['GET /v1/health', '/v1/health'],
  ['GET /v1/version', '/v1/version'],
  ['GET /v1/ready', '/v1/ready'],
  ['GET /v1/health/details', '/v1/health/details'],
  ['GET /v1/indexer', '/v1/indexer'],
  ['GET /v1/stats', '/v1/stats'],
  ['GET /v1/stats/aggregate', '/v1/stats/aggregate'],
  ['GET /v1/stats/disputes', '/v1/stats/disputes'],
  ['GET /v1/stats/funnel', '/v1/stats/funnel'],
  ['GET /v1/stats/daily', '/v1/stats/daily'],
  ['GET /v1/providers', '/v1/providers'],
  ['GET /v1/providers/{address}', `/v1/providers/${CLINIC}`],
  ['GET /v1/providers/{address}/services', `/v1/providers/${CLINIC}/services`],
  ['GET /v1/providers/{address}/stats', `/v1/providers/${CLINIC}/stats`],
  ['GET /v1/providers/{address}/history', `/v1/providers/${CLINIC}/history`],
  ['GET /v1/providers/{address}/onboarding', `/v1/providers/${CLINIC}/onboarding`],
  [
    'GET /v1/providers/{address}/availability',
    `/v1/providers/${CLINIC}/availability?from=2026-10-15T12:00:00.000Z`,
  ],
  [
    'GET /v1/providers/{address}/services/{code}/history',
    `/v1/providers/${CLINIC}/services/101/history`,
  ],
  ['GET /v1/countries', '/v1/countries'],
  ['GET /v1/services', '/v1/services'],
  ['GET /v1/services/{code}', '/v1/services/101'],
  ['GET /v1/stats/services', '/v1/stats/services'],
  ['GET /v1/funders/{address}', `/v1/funders/${FUNDER}`],
  ['GET /v1/vouchers', `/v1/vouchers?funder=${FUNDER}`],
  ['GET /v1/vouchers.csv', `/v1/vouchers.csv?funder=${FUNDER}`],
  ['GET /v1/vouchers/due', `/v1/vouchers/due?funder=${FUNDER}&within=7d`],
  ['GET /v1/vouchers/{id}', '/v1/vouchers/1'],
  ['GET /v1/vouchers/{id}/events', '/v1/vouchers/1/events'],
  ['GET /v1/vouchers/{id}/qr', '/v1/vouchers/1/qr'],
  ['GET /v1/disputes/{id}/timeline', '/v1/disputes/5/timeline'],
  ['GET /v1/transactions/{hash}/events', `/v1/transactions/${TX_HASH}/events`],
  ['GET /v1/receipts', `/v1/receipts?provider=${CLINIC}`],
  ['GET /v1/receipts.csv', `/v1/receipts.csv?provider=${CLINIC}`],
  ['GET /v1/receipts/summary', `/v1/receipts/summary?beneficiaryRef=${REF}`],
  ['GET /v1/receipts/{voucherId}/proof', '/v1/receipts/1/proof'],
  ['GET /v1/receipts/{voucherId}', '/v1/receipts/1'],
  ['GET /v1/feed.xml', '/v1/feed.xml'],
  ['GET /v1/deployments', '/v1/deployments'],
  ['GET /v1/governance', '/v1/governance'],
  ['GET /v1/attesters', '/v1/attesters'],
  ['GET /v1/attesters/{address}', `/v1/attesters/${ATTESTER}`],
  ['GET /v1/attesters/{address}/stats', `/v1/attesters/${ATTESTER}/stats`],
  ['GET /v1/sponsors', '/v1/sponsors'],
  ['GET /v1/sponsors/{address}', `/v1/sponsors/${SPONSOR_A}`],
  ['GET /schemas/provider-metadata.json', '/schemas/provider-metadata.json'],
  ['GET /.well-known/security.txt', '/.well-known/security.txt'],
  ['POST /v1/admin/indexer/pause', '/v1/admin/indexer/pause', ADMIN_REQUEST_OPTIONS],
  ['POST /v1/admin/indexer/resume', '/v1/admin/indexer/resume', ADMIN_REQUEST_OPTIONS],
  ['POST /v1/batch', '/v1/batch', BATCH_REQUEST_OPTIONS],
  ['GET /v1/webhooks/subscriptions', '/v1/webhooks/subscriptions'],
  ['GET /v1/webhooks/subscriptions/{id}', '/v1/webhooks/subscriptions/sub-1'],
  [
    'POST /v1/webhooks/subscriptions',
    '/v1/webhooks/subscriptions',
    {
      method: 'POST',
      expectedStatus: 201,
      payload: {
        url: 'https://clinic.example/second-hook',
        secret: 'snapshot-webhook-secret-0123456789',
        events: ['voucher_settled'],
        provider: CLINIC,
      },
    },
  ],
  [
    'PATCH /v1/webhooks/subscriptions/{id}',
    '/v1/webhooks/subscriptions/sub-1',
    { method: 'PATCH', payload: { active: false, events: null } },
  ],
  [
    'DELETE /v1/webhooks/subscriptions/{id}',
    '/v1/webhooks/subscriptions/sub-1',
    { method: 'DELETE' },
  ],
  ['GET /v1/providers/{address}/analytics', `/v1/providers/${CLINIC}/analytics`],
  ['GET /v1/beneficiaries/{address}/history', `/v1/beneficiaries/${FUNDER}/history`],
  ['GET /v1/sponsors/{address}/impact', `/v1/sponsors/${SPONSOR_A}/impact`],
  // Search requires an API key; the snapshot pins the problem response.
  ['GET /v1/search', '/v1/search?q=clinic', { expectedStatus: 401 }],
  ['GET /v1/vouchers/export', `/v1/vouchers/export?funder=${FUNDER}`],
  ['GET /v1/admin/audit-log', '/v1/admin/audit-log'],
  [
    'POST /v1/vouchers/bulk',
    '/v1/vouchers/bulk',
    { method: 'POST', payload: { ids: ['1', 'missing-id'] } },
  ],
  // Tenant-scoped (#411): without an integrator key the answer is 401.
  ['GET /v1/webhooks/deliveries', '/v1/webhooks/deliveries', { expectedStatus: 401 }],
  ['GET /v1/webhooks/deliveries/failed', '/v1/webhooks/deliveries/failed'],
  ['GET /v1/webhooks/deliveries/stats', '/v1/webhooks/deliveries/stats'],
  [
    'POST /v1/webhooks/deliveries/{id}/retry',
    '/v1/webhooks/deliveries/00000000-0000-4000-8000-000000000000/retry',
    // No delivery has this id: pins the problem response.
    { method: 'POST', expectedStatus: 404 },
  ],
  [
    'POST /v1/webhooks/test',
    '/v1/webhooks/test',
    {
      method: 'POST',
      payload: {
        url: 'https://clinic.example.test/hook',
        secret: 'snapshot-webhook-secret-0123456789',
      },
    },
  ],
];

function normaliseBody(key: string, body: unknown): unknown {
  if (key === 'GET /v1/health' && body && typeof body === 'object') {
    return { ...(body as Record<string, unknown>), uptimeSeconds: 0 };
  }
  if (key === 'GET /v1/health/details' && body && typeof body === 'object') {
    // Probe timings and clock readings differ on every run.
    const details = body as { dependencies: Record<string, Record<string, unknown>> };
    const dependencies = Object.fromEntries(
      Object.entries(details.dependencies).map(([name, dependency]) => [
        name,
        {
          ...dependency,
          durationMs: 0,
          ...('updatedAt' in dependency ? { updatedAt: '<indexer updated>' } : {}),
        },
      ]),
    );
    return { ...details, checkedAt: '<checked at>', durationMs: 0, dependencies };
  }
  if (key === 'GET /v1/version' && body && typeof body === 'object') {
    return { ...(body as Record<string, unknown>), startedAt: '<process start>' };
  }
  if (key === 'GET /v1/indexer' && body && typeof body === 'object') {
    return { ...(body as Record<string, unknown>), updatedAt: '<indexer updated>' };
  }
  const method = key.slice(0, key.indexOf(' '));
  const path = key.slice(key.indexOf(' ') + 1);
  const subscriptionBase =
    path === '/v1/webhooks/subscriptions' || path === '/webhooks/subscriptions';
  const subscriptionItem =
    path === '/v1/webhooks/subscriptions/{id}' || path === '/webhooks/subscriptions/{id}';
  if (body && typeof body === 'object') {
    if (method === 'POST' && subscriptionBase && 'id' in body) {
      return {
        ...(body as Record<string, unknown>),
        id: '<generated>',
        createdAt: '<timestamp>',
        updatedAt: '<timestamp>',
      };
    }
    if ((method === 'PATCH' || method === 'DELETE') && subscriptionItem) {
      return {
        ...(body as Record<string, unknown>),
        updatedAt: '<timestamp>',
      };
    }
    if ((path === '/v1/webhooks/test' || path === '/webhooks/test') && method === 'POST') {
      return {
        ...(body as Record<string, unknown>),
        deliveryId: '<generated>',
        latencyMs: 0,
      };
    }
  }
  return body;
}

async function capture(
  key: string,
  url: string,
  options: RequestOptions = {},
): Promise<SnapshotEntry> {
  const res = await app.inject({
    method: options.method ?? 'GET',
    url,
    headers: { 'x-forwarded-for': nextTestClientIp(), ...(options.headers ?? {}) },
    ...(options.payload === undefined ? {} : { payload: options.payload }),
  });
  const expectedStatus = options.expectedStatus ?? 200;
  if (res.statusCode !== expectedStatus) {
    throw new Error(`${key} (${url}) returned ${res.statusCode}: ${res.body}`);
  }
  const contentType = String(res.headers['content-type'] ?? '');
  let body: unknown;
  if (key === 'GET /metrics') {
    body = normaliseMetrics(res.body);
  } else if (contentType.includes('application/json')) {
    body = normaliseBody(key, res.json());
  } else {
    body = res.body;
  }
  return { request: url, status: res.statusCode, contentType, body };
}

type StreamCapture = {
  canonical: SnapshotEntry;
  alias: { status: number; contentType: string; body: string; headers: Record<string, unknown> };
};

/** Opens a real SSE connection, publishes one fixed signal and closes it. */
function captureStream(
  port: number,
  path: string,
  publish: boolean,
): Promise<{
  status: number;
  contentType: string;
  body: string;
  headers: Record<string, unknown>;
}> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: 'GET' },
      (res: IncomingMessage) => {
        let body = '';
        let sent = false;
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
          if (!sent && body.includes(': connected\n\n')) {
            sent = true;
            if (publish) publishVoucherSignals([STREAM_SIGNAL]);
          }
          if (body.includes('data: ') && body.endsWith('\n\n')) {
            req.destroy();
            resolve({
              status: res.statusCode ?? 0,
              contentType: String(res.headers['content-type'] ?? ''),
              body,
              headers: res.headers as Record<string, unknown>,
            });
          }
        });
        res.on('error', (err) => {
          if ((err as NodeJS.ErrnoException).code !== 'ECONNRESET') reject(err);
        });
      },
    );
    req.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ECONNRESET' && code !== 'EPIPE') reject(err);
    });
    req.setTimeout(5_000, () => {
      req.destroy();
      reject(new Error(`timed out opening stream ${path}`));
    });
    req.end();
  });
}

async function captureStreamPair(): Promise<StreamCapture> {
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const port = Number(new URL(address).port);
  const canonical = await captureStream(port, '/v1/stream?voucher=1', true);
  const alias = await captureStream(port, '/stream?voucher=1', true);
  return {
    canonical: {
      request: '/v1/stream?voucher=1',
      status: canonical.status,
      contentType: canonical.contentType,
      body: canonical.body,
    },
    alias,
  };
}

describe('API response payload snapshots (#485)', () => {
  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    previousRenderCommit = process.env.RENDER_GIT_COMMIT;
    previousGitCommit = process.env.GIT_COMMIT;
    delete process.env.RENDER_GIT_COMMIT;
    delete process.env.GIT_COMMIT;

    vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 170 } as never);
    // The webhook test route posts to a receiver; answer locally so the
    // snapshot does not depend on the network or the latency of a real call.
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ok', { status: 200 }));
    await clearDatabase();
    await seedFixture();
    resetStatsCache();
    app = await buildApp({ logger: false });
    await app.ready();
  }, 30_000);

  afterAll(async () => {
    if (previousRenderCommit === undefined) delete process.env.RENDER_GIT_COMMIT;
    else process.env.RENDER_GIT_COMMIT = previousRenderCommit;
    if (previousGitCommit === undefined) delete process.env.GIT_COMMIT;
    else process.env.GIT_COMMIT = previousGitCommit;
    vi.restoreAllMocks();
    vi.useRealTimers();
    await app?.close();
    await clearDatabase();
    await prisma.$disconnect();
  });

  it('matches the committed response payload snapshot', async () => {
    const snapshots: Record<string, SnapshotEntry> = {};

    for (const [key, url, options] of REQUESTS) {
      snapshots[key] = await capture(key, url, options);
    }

    // Metrics are cumulative over the requests above, so capturing them after
    // the fixed request order makes the normalised set deterministic.
    const metrics = await app.inject({
      method: 'GET',
      url: '/metrics',
      headers: { 'x-forwarded-for': nextTestClientIp() },
    });
    expect(metrics.statusCode).toBe(200);
    snapshots['GET /metrics'] = {
      request: '/metrics',
      status: metrics.statusCode,
      contentType: String(metrics.headers['content-type'] ?? ''),
      body: normaliseMetrics(metrics.body),
    };

    const stream = await captureStreamPair();
    expect(stream.canonical.status).toBe(200);
    expect(stream.alias.status).toBe(200);
    expect(stream.alias.headers.deprecation).toBe('true');
    expect(stream.alias.contentType).toBe(stream.canonical.contentType);
    expect(stream.alias.body).toBe(stream.canonical.body);
    snapshots['GET /v1/stream'] = stream.canonical;

    const ordered = Object.fromEntries(
      Object.entries(snapshots).sort(([a], [b]) => a.localeCompare(b)),
    );
    await expect(`${JSON.stringify(ordered, null, 2)}\n`).toMatchFileSnapshot(
      './snapshots/api-response-payloads.json',
    );
  }, 30_000);

  it('covers every documented operation and keeps legacy aliases identical', async () => {
    const spec = JSON.parse(
      await readFile(new URL('../../openapi.json', import.meta.url), 'utf8'),
    ) as { paths: Record<string, Record<string, unknown>> };
    const snapshot = JSON.parse(
      await readFile(new URL('./snapshots/api-response-payloads.json', import.meta.url), 'utf8'),
    ) as Record<string, SnapshotEntry>;

    // The first test mutates subscriptions through the write routes; start
    // from the same fixture the snapshots were captured against.
    await clearDatabase();
    await seedFixture();
    resetStatsCache();

    let v2Seeded = false;
    for (const [path, operations] of Object.entries(spec.paths)) {
      // `/v2` (#431) and the unversioned aliases run the same handlers as
      // `/v1`, so both are checked against the /v1 snapshot.
      const isV2 = path.startsWith('/v2/');
      const canonicalPath = path.startsWith('/v1/')
        ? path
        : `/v1${isV2 ? path.slice('/v2'.length) : path}`;
      for (const method of Object.keys(operations)) {
        const key = `${method.toUpperCase()} ${canonicalPath}`;
        expect(snapshot[key], `${key} must have a snapshot`).toBeDefined();

        if (path.startsWith('/v1/')) continue;

        // Every unversioned endpoint in the specification is a deprecated
        // alias of its /v1 sibling: same status and same payload.
        if (key === 'GET /v1/stream') continue; // checked over a live socket above
        const canonical = REQUESTS.find(([k]) => k === key);
        expect(canonical, `${key} must have a request`).toBeDefined();
        const aliasUrl = canonical![1].replace(/^\/v1\//, isV2 ? '/v2/' : '/');
        if (isV2 && !v2Seeded) {
          // `/v2` replays the same writes in the same order, so it starts
          // from the fixture the /v1 snapshot saw, not from the rows the
          // legacy aliases already changed.
          v2Seeded = true;
          await clearDatabase();
          await seedFixture();
          resetStatsCache();
        }
        const alias = await capture(key, aliasUrl, canonical![2]);
        expect(alias.status).toBe(snapshot[key]!.status);
        // A problem response names the path it answered in `instance`, which
        // is the only part allowed to differ between namespaces.
        const aliasBody =
          typeof alias.body === 'string'
            ? alias.body.replace(/"instance":"\/(?:v2\/)?(?!v1\/)/, '"instance":"/v1/')
            : alias.body;
        expect(aliasBody).toEqual(snapshot[key]!.body);
      }
    }
  }, 30_000);
});

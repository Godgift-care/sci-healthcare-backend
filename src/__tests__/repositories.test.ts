import { Keypair } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import * as attesterRepository from '../repositories/attesters.js';
import * as contractEventRepository from '../repositories/contract-events.js';
import * as providerRepository from '../repositories/providers.js';
import * as receiptRepository from '../repositories/receipts.js';
import * as voucherRepository from '../repositories/vouchers.js';

/**
 * The repository layer on its own, without HTTP (#471).
 *
 * The route suites cover what each endpoint answers. These cover the parts
 * that are easy to get subtly wrong and that a page of results rarely shows:
 * keyset boundaries, tie-breaks and inclusive versus exclusive bounds. Every
 * row belongs to a clinic created here, because the suite shares a database.
 */

const CLINIC = Keypair.random().publicKey();
const FUNDER = Keypair.random().publicKey();
const ATTESTER = Keypair.random().publicKey();
const REF = 'ab'.repeat(32);
const T0 = new Date('2026-03-01T00:00:00.000Z');
const T1 = new Date('2026-04-01T00:00:00.000Z');

/** Two numbered vouchers and two unnumbered ones, all created at one instant. */
const VOUCHERS = [
  { id: '7710009', seq: 7_710_009, amount: '9' },
  { id: '7710010', seq: 7_710_010, amount: '10' },
  { id: 'repo-a', seq: null, amount: '100' },
  { id: 'repo-b', seq: null, amount: '2000' },
];
const IDS = VOUCHERS.map((v) => v.id);

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

async function clear(): Promise<void> {
  await prisma.contractEvent.deleteMany({ where: { voucherId: { in: IDS } } });
  await prisma.receipt.deleteMany({ where: { providerAddress: CLINIC } });
  await prisma.voucher.deleteMany({ where: { providerAddress: CLINIC } });
  await prisma.attester.deleteMany({ where: { address: ATTESTER } });
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
}

beforeAll(async () => {
  await clear();
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Repository Fixture Clinic',
      country: 'GH',
      status: 'Active',
      registeredAt: T0,
    },
  });
  for (const voucher of VOUCHERS) {
    await prisma.voucher.create({
      data: {
        ...voucher,
        funder: FUNDER,
        providerAddress: CLINIC,
        beneficiaryRef: REF,
        serviceCode: 1,
        status: voucher.id === '7710009' ? 'Disputed' : 'Funded',
        attestedBy: voucher.id === '7710009' ? ATTESTER : null,
        createdAt: T0,
        expiresAt: T1,
      },
    });
  }
  for (const [voucherId, settledAt] of [
    ['7710009', T0],
    ['7710010', T0],
    ['repo-a', T1],
  ] as const) {
    await prisma.receipt.create({
      data: {
        voucherId,
        settledAt,
        providerAddress: CLINIC,
        beneficiaryRef: REF,
        serviceCode: 1,
        amount: '5',
      },
    });
  }
  await prisma.attester.create({ data: { address: ATTESTER, active: false, addedAt: T0 } });
});

afterAll(clear);

describe('voucher repository', () => {
  const filter = { provider: CLINIC };
  const select = { id: true, createdAt: true } as const;

  it('walks every voucher once by keyset, numbered ids first and numerically', async () => {
    const seen: string[] = [];
    let page = await voucherRepository.listVouchers({
      filter,
      select,
      sort: 'createdAt',
      order: 'desc',
      take: 1,
      skip: 0,
    });
    while (page.length > 0) {
      const last = page[page.length - 1]!;
      seen.push(last.id);
      page = await voucherRepository.listVouchersAfter({ filter, after: last, select, take: 1 });
    }
    expect(seen).toEqual(['7710010', '7710009', 'repo-b', 'repo-a']);
  });

  it('resumes after a voucher that no longer exists, from its numeric id', async () => {
    const after = { createdAt: T0, id: '7710011' };
    const rows = await voucherRepository.listVouchersAfter({ filter, after, select, take: 10 });
    expect(ids(rows)).toEqual(['7710010', '7710009', 'repo-b', 'repo-a']);
  });

  it('keeps the filter on every keyset page', async () => {
    const rows = await voucherRepository.listVouchersAfter({
      filter: { ...filter, status: ['Disputed'] },
      after: { createdAt: T0, id: '7710010' },
      select,
      take: 10,
    });
    expect(ids(rows)).toEqual(['7710009']);
  });

  it('compares amounts numerically, with inclusive bounds', async () => {
    const count = (minAmount?: string, maxAmount?: string) =>
      voucherRepository.countVouchers({ ...filter, minAmount, maxAmount });
    expect(await count('10', '100')).toBe(2);
    expect(await count(undefined, '9')).toBe(1);
    // Wider than any i128: above every stored amount rather than an error.
    expect(await count('9'.repeat(60))).toBe(0);
    expect(await count(undefined, '9'.repeat(60))).toBe(4);
  });

  it('exports in batches that neither skip nor repeat a voucher', async () => {
    const first = await voucherRepository.listVoucherBatch(filter, 3);
    const rest = await voucherRepository.listVoucherBatch(filter, 3, first[2]!.id);
    expect(ids([...first, ...rest])).toEqual(['7710009', '7710010', 'repo-a', 'repo-b']);
  });

  it('counts attestations and the ones that were disputed', async () => {
    expect(await voucherRepository.countAttestations(ATTESTER)).toBe(1);
    expect(await voucherRepository.countDisputedAttestations(ATTESTER)).toBe(1);
    expect(await voucherRepository.countAttestationsByAttester([ATTESTER, FUNDER])).toEqual(
      new Map([[ATTESTER, 1]]),
    );
    expect(await voucherRepository.countAttestationsByAttester([])).toEqual(new Map());
  });
});

describe('receipt repository', () => {
  const filter = { provider: CLINIC };

  it('bounds a period with an inclusive start and an exclusive end', async () => {
    expect(await receiptRepository.countReceipts({ ...filter, from: T0, to: T1 })).toBe(2);
    expect(await receiptRepository.countReceipts({ ...filter, from: T1 })).toBe(1);
  });

  it('pages by keyset in both orders, breaking ties on the voucher id', async () => {
    for (const order of ['asc', 'desc'] as const) {
      const all = await receiptRepository.listReceiptBatch(filter, order, 10);
      const walked: string[] = [];
      let after: { settledAt: Date; voucherId: string } | undefined;
      for (;;) {
        const [row] = await receiptRepository.listReceiptBatch(filter, order, 1, after);
        if (!row) break;
        walked.push(row.voucherId);
        after = row;
      }
      expect(walked).toEqual(all.map((row) => row.voucherId));
      expect(walked).toHaveLength(3);
    }
  });
});

describe('provider repository', () => {
  it('matches a name case-insensitively on both engines', async () => {
    const filter = { q: 'rEPOSITORY fixture' };
    expect(await providerRepository.countProviders(filter)).toBe(1);
    expect(await providerRepository.countProviders({ ...filter, status: 'Retired' })).toBe(0);
  });

  it('resolves a country and clinic to addresses only when both match', async () => {
    const lookup = providerRepository.listProviderAddresses;
    expect(await lookup({ country: 'GH', address: CLINIC })).toEqual([CLINIC]);
    expect(await lookup({ country: 'KE', address: CLINIC })).toEqual([]);
  });
});

describe('attester and event repositories', () => {
  it('places a removed attester after every active position', async () => {
    const after = { active: true, addedAt: new Date(0), address: '' };
    const all = await attesterRepository.listAttestersAfter({ activeOnly: false }, after, 1000);
    expect(all.map((row) => row.address)).toContain(ATTESTER);
    const active = await attesterRepository.listAttestersAfter({ activeOnly: true }, after, 1000);
    expect(active).toEqual([]);
  });

  it('replays only the named events strictly after a position, in chain order', async () => {
    const event = (id: string, ledger: number, name: string) => ({
      id,
      ledger,
      name,
      contract: 'voucher',
      contractId: 'C',
      txHash: 'f'.repeat(64),
      voucherId: '7710009',
      closedAt: T0,
      data: '{}',
    });
    await prisma.contractEvent.createMany({
      data: [
        event('repo-3', 11, 'voucher_attested'),
        event('repo-2', 10, 'voucher_claimed'),
        event('repo-1', 10, 'voucher_created'),
        event('repo-4', 12, 'something_else'),
      ],
    });
    const rows = await contractEventRepository.listVoucherEventsAfter({
      voucherIds: ['7710009'],
      names: ['voucher_created', 'voucher_claimed', 'voucher_attested'],
      after: { ledger: 10, id: 'repo-1' },
      take: 10,
    });
    expect(ids(rows)).toEqual(['repo-2', 'repo-3']);
  });
});

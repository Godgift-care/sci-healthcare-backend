import { nativeToScVal, StrKey } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';

import { beneficiaryRef, isValidRef, refsMatch } from '../lib/beneficiary.js';
import { API_DOCS, openapiDocsTransform } from '../lib/openapi.js';
import { computeMedian, evaluateRegression } from '../lib/perf.js';
import { openVoucherCounts, providerDetails, serialiseProviderDetail } from '../lib/providers.js';
import { csvCell } from '../lib/csv.js';
import { receiptsByVoucherId, serialiseReceipt } from '../lib/receipts.js';
import {
  formatServicePrice,
  scheduledPriceOf,
  serviceLabels,
  serviceKey,
  topFundedServices,
} from '../lib/services.js';
import { assertSafeDestination, isPrivateAddress } from '../lib/url-safety.js';
import { deployedCommit } from '../lib/version.js';
import { ContractReadError, readContract, server, validateContractIds } from '../stellar/client.js';
import { listFailed, serializeRaw, showFailed } from '../stellar/failed.js';
import {
  asAddress,
  asAmount,
  asBoolean,
  asHex,
  asId,
  asNumber,
  asTimestamp,
  decodeEvent,
  providerStatusName,
  serialiseEventData,
  voucherStatusName,
} from '../stellar/events.js';
import { topicProvider, voucherSignal } from '../stellar/handlers/voucher.js';

describe('event decoder edge cases', () => {
  it('returns null for malformed topics and handles unreadable values', () => {
    expect(
      decodeEvent({
        id: '1',
        contractId: 'c',
        ledger: 1,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        topic: ['not-base64'],
        value: 'also-bad',
      }),
    ).toBeNull();

    const decoded = decodeEvent({
      id: '2',
      contractId: 'c',
      txHash: 42,
      ledger: 2,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      topic: [nativeToScVal('provider_registered', { type: 'symbol' }).toXDR('base64')],
      value: 'not-base64',
    });
    expect(decoded).toMatchObject({
      id: '2',
      name: 'provider_registered',
      txHash: '',
      fields: {},
    });
  });

  it('covers scalar converters and their error branches', () => {
    expect(asAmount(10n)).toBe('10');
    expect(asAmount('12')).toBe('12');
    expect(asAmount(13)).toBe('13');
    expect(() => asAmount(1.5)).toThrow(TypeError);

    expect(asId(1n)).toBe('1');
    expect(asId(2)).toBe('2');
    expect(asId('x')).toBe('x');
    expect(() => asId({})).toThrow(TypeError);

    expect(asNumber(1n)).toBe(1);
    expect(asNumber(2)).toBe(2);
    expect(() => asNumber('3')).toThrow(TypeError);

    expect(asBoolean(true)).toBe(true);
    expect(asBoolean(false)).toBe(false);
    expect(asBoolean(1n)).toBe(true);
    expect(asBoolean(0n)).toBe(false);
    expect(asBoolean(2)).toBe(true);
    expect(asBoolean(0)).toBe(false);
    expect(asBoolean('true')).toBe(true);
    expect(asBoolean('false')).toBe(false);
    expect(() => asBoolean('yes')).toThrow(TypeError);

    expect(asHex(new Uint8Array([0xab, 0xcd]))).toBe('abcd');
    expect(asHex(Buffer.from([0x01, 0x02]))).toBe('0102');
    expect(asHex('beef')).toBe('beef');
    expect(() => asHex(1)).toThrow(TypeError);

    expect(asAddress('G'.repeat(56))).toBe('G'.repeat(56));
    expect(() => asAddress('short')).toThrow(TypeError);
    expect(asTimestamp(10).getTime()).toBe(10_000);
    expect(providerStatusName('Active')).toBe('Active');
    expect(providerStatusName(1n)).toBe('Active');
    expect(providerStatusName(99)).toBe('Unknown');
    expect(voucherStatusName('Settled')).toBe('Settled');
    expect(voucherStatusName(3n)).toBe('Settled');
    expect(voucherStatusName(99)).toBe('Unknown');
    expect(serialiseEventData({ n: 1n, b: Buffer.from([1]), d: new Date(0) })).toContain('"n":"1"');
  });
});

describe('pure service and provider helpers', () => {
  it('handles reserved price schedules and empty label batches', async () => {
    const row = { price: '100', upcomingPrice: null, upcomingFrom: null };
    expect(scheduledPriceOf(row, new Date(0))).toBe(row);
    expect(
      scheduledPriceOf({ price: '1', upcomingPrice: '2', upcomingFrom: null }, new Date(0)),
    ).toEqual({ price: '1', upcomingPrice: '2', upcomingFrom: null });
    expect(
      scheduledPriceOf({ price: '1', upcomingPrice: null, upcomingFrom: new Date(0) }, new Date(0)),
    ).toEqual({ price: '1', upcomingPrice: null, upcomingFrom: new Date(0) });
    expect(formatServicePrice(row).price).toBe('100');

    const future = {
      price: '100',
      upcomingPrice: '200',
      upcomingFrom: new Date(10_000),
    };
    expect(scheduledPriceOf(future, new Date(5_000))).toBe(future);
    expect(scheduledPriceOf(future, new Date(10_000))).toEqual({
      price: '200',
      upcomingPrice: null,
      upcomingFrom: null,
    });
    expect(formatServicePrice(future, new Date(5_000)).upcomingPrice).toBe('200');
    expect(serviceKey('p', 2)).toBe('p:2');
    expect(await serviceLabels([])).toEqual(new Map());
    expect(await topFundedServices([], 5)).toEqual([]);
    expect(
      await topFundedServices([{ providerAddress: 'p', serviceCode: 1, value: 10 }], 5),
    ).toHaveLength(1);
    expect(
      await topFundedServices(
        [
          { providerAddress: 'p', serviceCode: 1, value: 10 },
          { providerAddress: 'p', serviceCode: 1, value: 20 },
        ],
        0,
      ),
    ).toEqual([]);
  });

  it('serialises missing clinic metadata and empty provider lists', async () => {
    const receipt = serialiseReceipt(
      {
        voucherId: 'v',
        providerAddress: 'p',
        serviceCode: 1,
        amount: '100',
        settledAt: null,
      } as never,
      new Map(),
      new Map(),
    );
    expect(receipt.provider).toEqual({ address: 'p', name: null, country: null });
    expect(receipt.serviceLabel).toBeNull();
    expect(await receiptsByVoucherId([])).toEqual(new Map());
    expect(csvCell(new Date(0))).toBe('1970-01-01T00:00:00.000Z');
    expect(csvCell(true)).toBe('true');
    expect(csvCell({ a: 1 })).toContain('a');

    const detail = serialiseProviderDetail(
      {
        address: 'p',
        name: 'Clinic',
        country: 'NG',
        status: 'Active',
        statusReason: null,
        registeredAt: new Date(0),
        // Required since the `sort=updated` keyset (#234).
        updatedAt: new Date(0),
        metadata: null,
        metadataUri: null,
        metadataStatus: null,
        metadataError: null,
        capacity: null,
        services: [
          {
            code: 2,
            label: 'B',
            price: '100',
            upcomingPrice: null,
            upcomingFrom: null,
            active: true,
          },
          {
            code: 1,
            label: 'A',
            price: '200',
            upcomingPrice: '300',
            upcomingFrom: new Date(1000),
            active: false,
          },
        ],
      },
      0,
      new Date(0),
    );
    expect(detail.services.map((s) => s.code)).toEqual([1, 2]);
    expect(await openVoucherCounts([])).toEqual(new Map());
    expect(await providerDetails([])).toEqual(new Map());
  });

  it('covers beneficiary and regression helpers', () => {
    expect(() => beneficiaryRef(' ', 'k'.repeat(32))).toThrow();
    expect(() => beneficiaryRef('id', 'short')).toThrow();
    expect(beneficiaryRef(' ID ', 'k'.repeat(32))).toBe(beneficiaryRef('id', 'k'.repeat(32)));
    expect(refsMatch('aa', 'aa')).toBe(true);
    expect(refsMatch('a', 'bb')).toBe(false);
    expect(isValidRef('a'.repeat(64))).toBe(true);
    expect(isValidRef('a'.repeat(63))).toBe(false);

    expect(computeMedian([])).toBe(0);
    expect(computeMedian([3, 1, 2])).toBe(2);
    expect(computeMedian([4, 1, 3, 2])).toBe(2.5);
    const baseline = {
      tolerance: 0.1,
      routes: {
        '/a': { p95: 10 },
        '/b': { p95: 10, name: 'B' },
      },
    };
    expect(evaluateRegression({ '/a': [20], '/b': [1] }, baseline).passed).toBe(false);
    expect(evaluateRegression({}, { routes: { '/x': { p95: 1 } } }).passed).toBe(true);
  });

  it('covers version and destination-safety branches', async () => {
    expect(deployedCommit({})).toBeNull();
    expect(deployedCommit({ RENDER_GIT_COMMIT: '  ' })).toBeNull();
    expect(deployedCommit({ GIT_COMMIT: ' abc ' })).toBe('abc');

    expect(isPrivateAddress('10.0.0.1')).toBe(true);
    expect(isPrivateAddress('8.8.8.8')).toBe(false);
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('::')).toBe(true);
    expect(isPrivateAddress('fc00::1')).toBe(true);
    expect(isPrivateAddress('fe80::1')).toBe(true);
    expect(isPrivateAddress('ff00::1')).toBe(true);
    expect(isPrivateAddress('2001:db8::1')).toBe(false);
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('::192.168.0.1')).toBe(true);

    await expect(assertSafeDestination('not a url')).rejects.toThrow('not a valid URL');
    await expect(assertSafeDestination('ftp://example.com')).rejects.toThrow('not http(s)');
    await expect(assertSafeDestination('http://example.com', { allowPrivate: true })).resolves.toBe(
      undefined,
    );
    await expect(
      assertSafeDestination('http://example.com', {
        resolve: async () => {
          throw new Error('dns down');
        },
      }),
    ).rejects.toThrow('dns down');
    await expect(
      assertSafeDestination('http://example.com', { resolve: async () => [] }),
    ).rejects.toThrow('no addresses');
    await expect(
      assertSafeDestination('http://example.com', {
        resolve: async () => [{ address: '10.0.0.1', family: 4 }],
      }),
    ).rejects.toThrow('private');
    await expect(assertSafeDestination('http://127.0.0.1')).rejects.toThrow('private');
    await expect(assertSafeDestination(new URL('http://localhost'))).rejects.toThrow();
  });
});

describe('openapi transform and contract validation branches', () => {
  it('handles swagger documents, unknown routes and documented routes', () => {
    const swagger = { swaggerObject: { swagger: '2.0' } };
    expect(openapiDocsTransform(swagger as never)).toBe(swagger.swaggerObject);

    const entry = Object.entries(API_DOCS)[0]!;
    const [key, value] = entry;
    const [method, url] = key.split(' ');
    const document = {
      openapiObject: {
        paths: {
          [url!]: { [method!.toLowerCase()]: { responses: undefined } },
          '/undocumented': { get: {} },
        },
      },
    };
    const result = openapiDocsTransform(document as never) as unknown as {
      components: { schemas: Record<string, unknown> };
      paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
    };
    expect(result.components.schemas.ErrorEnvelope).toBeDefined();
    expect(result.paths[url!]![method!.toLowerCase()]!.responses).toBeDefined();
    expect(value).toBeDefined();
  });

  it('reads contract simulations and maps every error shape', async () => {
    const id = StrKey.encodeContract(Buffer.alloc(32));
    const spy = vi.spyOn(server, 'simulateTransaction');
    try {
      spy.mockResolvedValueOnce({ error: 'boom' } as never);
      await expect(readContract(id, 'get')).rejects.toBeInstanceOf(ContractReadError);
      spy.mockResolvedValueOnce({} as never);
      await expect(readContract(id, 'get')).rejects.toThrow('simulation returned no value');
      spy.mockResolvedValueOnce({
        result: { retval: nativeToScVal('ok', { type: 'symbol' }) },
      } as never);
      await expect(readContract(id, 'get')).resolves.toBe('ok');
    } finally {
      spy.mockRestore();
    }
  });

  it('validates contract ids and reports both error shapes', async () => {
    const ok = { getContractInstance: async () => ({}) } as never;
    await expect(validateContractIds(['a', 'a'], ok)).resolves.toBeUndefined();

    const bad = {
      getContractInstance: async () => {
        throw new Error('missing');
      },
    };
    await expect(validateContractIds(['a'], bad as never)).rejects.toThrow('RPC error: missing');

    const badNonError = {
      getContractInstance: async () => {
        throw 'nope';
      },
    };
    await expect(validateContractIds(['a'], badNonError as never)).rejects.toThrow(
      'RPC error: nope',
    );
  });
});

describe('failed-event helpers', () => {
  it('serialises string and parsed event shapes', () => {
    const value = nativeToScVal(1, { type: 'i128' });
    expect(
      JSON.parse(
        serializeRaw({
          id: 'e',
          contractId: 'c',
          txHash: 'tx',
          ledger: 1,
          ledgerClosedAt: '2026-01-01T00:00:00Z',
          topic: [value],
          value,
        } as never),
      ),
    ).toMatchObject({ txHash: 'tx' });
    const parsed = JSON.parse(
      serializeRaw({
        id: 'e',
        contractId: 'c',
        ledger: 1,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        value: 'AAAA',
      } as never),
    ) as Record<string, unknown>;
    expect(parsed.topic).toEqual([]);
    expect(parsed).not.toHaveProperty('txHash');
  });

  it('returns null for missing and resolved failed events, and decodes live rows', async () => {
    const raw = JSON.stringify({
      id: 'bad',
      contractId: 'c',
      ledger: 1,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      topic: ['bad'],
      value: 'bad',
    });
    const base = {
      name: 'voucher_created',
      ledger: 1,
      raw,
      error: 'boom',
      attempts: 1,
      firstSeen: new Date(0),
      lastSeen: new Date(0),
    };
    await prisma.failedEvent.create({ data: { id: 'bc-live', ...base } });
    await prisma.failedEvent.create({
      data: { id: 'bc-resolved', ...base, resolvedAt: new Date(0) },
    });
    try {
      expect(Array.isArray(await listFailed())).toBe(true);
      expect(await showFailed('bc-missing')).toBeNull();
      expect(await showFailed('bc-resolved')).toBeNull();
      expect(await showFailed('bc-live')).toMatchObject({ id: 'bc-live', decoded: null });
    } finally {
      await prisma.failedEvent.deleteMany({ where: { id: { in: ['bc-live', 'bc-resolved'] } } });
    }
  });
});

describe('voucher signal helper branches', () => {
  it('reads a valid topic provider and builds a signal', () => {
    const provider = 'G'.repeat(56);
    expect(topicProvider({ fields: { provider } } as never)).toBe(provider);
    expect(topicProvider({ fields: { provider: 'short' } } as never)).toBeNull();
    expect(
      voucherSignal(
        {
          id: 'id',
          name: 'voucher_claimed',
          fields: { voucher_id: 7 },
          ledger: 1,
          txHash: 'tx',
          ledgerClosedAt: new Date(0),
        } as never,
        'Claimed',
        provider,
      ),
    ).toMatchObject({ voucherId: '7', providerAddress: provider });
  });
});

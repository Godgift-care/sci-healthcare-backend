import { nativeToScVal, rpc, xdr } from '@stellar/stellar-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import {
  contractIdsForType,
  contractName,
  deploymentIndexForContract,
  env,
  getAllDeployments,
  parseRpcUrls,
  redactRpcUrl,
} from '../env.js';
import {
  fetchProviderMetadata,
  isPermanentMetadataError,
  MetadataFetchError,
  METADATA_MAX_REDIRECTS,
} from '../lib/provider-metadata.js';
import { formatServicePrice, scheduledPriceOf, topFundedServices } from '../lib/services.js';
import { importSnapshot } from '../lib/snapshot.js';
import {
  assertSafeDestination,
  isPrivateAddress,
  UnsafeDestinationError,
} from '../lib/url-safety.js';
import {
  addressToScVal,
  ContractReadError,
  latestLedger,
  readContract,
  server,
  validateContractIds,
} from '../stellar/client.js';
import { asAmount, asBoolean, asHex, asId, asNumber } from '../stellar/events.js';
import { listFailed, recordFailure, retryFailed, showFailed } from '../stellar/failed.js';
import { reconcileRegistry, registryReader } from '../stellar/reconcile-registry.js';

const CLINIC_A = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const CLINIC_B = 'GDRHSGBLCHN4DNXQMIHWR3XJH4JM4ZNEIZGURNG42KSQVYULDW3PQH3I';

describe('services helper coverage', () => {
  beforeEach(async () => {
    await prisma.receipt.deleteMany();
    await prisma.voucher.deleteMany();
    await prisma.service.deleteMany();
    await prisma.provider.deleteMany();
  });

  afterAll(async () => {
    await prisma.receipt.deleteMany();
    await prisma.voucher.deleteMany();
    await prisma.service.deleteMany();
    await prisma.provider.deleteMany();
    await prisma.$disconnect();
  });

  it('ranks topFundedServices, resolves labels, and respects limits', async () => {
    await prisma.provider.create({
      data: {
        address: CLINIC_A,
        name: 'Clinic A',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(),
        services: {
          create: [{ id: `${CLINIC_A}:101`, code: 101, label: 'Consult', price: '100' }],
        },
      },
    });

    const ranked = await topFundedServices(
      [
        { providerAddress: CLINIC_A, serviceCode: 101, value: 300 },
        { providerAddress: CLINIC_A, serviceCode: 101, value: 200 },
        { providerAddress: CLINIC_B, serviceCode: 202, value: 900 },
      ],
      10,
    );

    expect(ranked).toEqual([
      {
        id: `${CLINIC_B}:202`,
        providerAddress: CLINIC_B,
        serviceCode: 202,
        label: null,
        count: 1,
        value: 900,
      },
      {
        id: `${CLINIC_A}:101`,
        providerAddress: CLINIC_A,
        serviceCode: 101,
        label: 'Consult',
        count: 2,
        value: 500,
      },
    ]);

    expect(await topFundedServices([], 5)).toEqual([]);
    expect(
      await topFundedServices([{ providerAddress: CLINIC_A, serviceCode: 101, value: 1 }], -1),
    ).toEqual([]);
  });

  it('resolves scheduled prices before and after effective time', () => {
    const future = new Date(Date.now() + 60_000);
    const past = new Date(Date.now() - 60_000);
    const now = new Date();

    expect(
      scheduledPriceOf({ price: '100', upcomingPrice: null, upcomingFrom: null }, now),
    ).toEqual({ price: '100', upcomingPrice: null, upcomingFrom: null });
    expect(
      scheduledPriceOf({ price: '100', upcomingPrice: '200', upcomingFrom: future }, now),
    ).toEqual({ price: '100', upcomingPrice: '200', upcomingFrom: future });
    expect(
      formatServicePrice({ price: '100', upcomingPrice: '200', upcomingFrom: past }, now),
    ).toMatchObject({ price: '200', upcomingPrice: null, upcomingFrom: null });
  });
});

describe('stellar failed-event and client helpers', () => {
  beforeEach(async () => {
    await prisma.failedEvent.deleteMany();
  });

  it('lists, shows, and retries failed events including edge cases', async () => {
    const raw = {
      id: 'fail-evt-1',
      contractId: env.REGISTRY_CONTRACT_ID,
      txHash: 'a'.repeat(64),
      ledger: 123,
      ledgerClosedAt: new Date().toISOString(),
      topic: [nativeToScVal('provider_registered', { type: 'symbol' })],
      value: nativeToScVal({
        provider: CLINIC_A,
        name: 'Clinic A',
        country: 'NG',
      }),
    };

    await recordFailure(
      prisma,
      raw as never,
      {
        id: 'fail-evt-1',
        contractId: env.REGISTRY_CONTRACT_ID,
        name: 'provider_registered',
        ledger: 123,
        txHash: 'a'.repeat(64),
        ledgerClosedAt: new Date(),
        fields: {},
      },
      'non-error failure',
    );

    const listed = await listFailed();
    expect(listed.map((r) => r.id)).toEqual(['fail-evt-1']);

    const shown = await showFailed('fail-evt-1');
    expect(shown).toMatchObject({ id: 'fail-evt-1', error: 'non-error failure' });
    expect(await showFailed('nonexistent')).toBeNull();

    const retryById = await retryFailed(async () => undefined, 'fail-evt-1');
    expect(retryById).toEqual({ retried: 1, recovered: 1, remaining: 0 });
    expect(await showFailed('fail-evt-1')).toBeNull();

    await prisma.failedEvent.create({
      data: {
        id: 'fail-bad-decode',
        name: 'unknown',
        ledger: 124,
        raw: JSON.stringify({
          id: 'fail-bad-decode',
          contractId: env.REGISTRY_CONTRACT_ID,
          ledger: 124,
          ledgerClosedAt: new Date().toISOString(),
          topic: [],
          value: xdr.ScVal.scvVoid().toXDR('base64'),
        }),
        error: 'initial',
        attempts: 1,
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });
    const unrecoverable = await retryFailed(async () => undefined, 'fail-bad-decode');
    expect(unrecoverable).toEqual({ retried: 1, recovered: 0, remaining: 1 });
  });

  it('exercises readContract, addressToScVal, latestLedger, and validateContractIds', async () => {
    expect(addressToScVal(CLINIC_A)).toBeInstanceOf(xdr.ScVal);

    const validContractId = 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M';
    const simSpy = vi.spyOn(server, 'simulateTransaction');
    const latestSpy = vi.spyOn(server, 'getLatestLedger');
    try {
      simSpy.mockResolvedValueOnce({
        id: '1',
        latestLedger: 10,
        result: { retval: nativeToScVal('ok') },
      } as unknown as rpc.Api.SimulateTransactionResponse);
      expect(await readContract<string>(validContractId, 'ping')).toBe('ok');

      simSpy.mockResolvedValueOnce({
        id: '2',
        latestLedger: 10,
        error: 'HostError: trap',
      } as unknown as rpc.Api.SimulateTransactionResponse);
      await expect(readContract(validContractId, 'ping')).rejects.toBeInstanceOf(ContractReadError);

      simSpy.mockResolvedValueOnce({
        id: '3',
        latestLedger: 10,
      } as unknown as rpc.Api.SimulateTransactionResponse);
      await expect(readContract(validContractId, 'ping')).rejects.toThrow(/returned no value/);

      latestSpy.mockResolvedValueOnce({ sequence: 777 } as never);
      expect(await latestLedger()).toBe(777);

      const reader = {
        getContractInstance: vi
          .fn()
          .mockResolvedValueOnce({})
          .mockRejectedValueOnce('string rpc error'),
      };
      await expect(validateContractIds(['C1', 'C1'], reader)).resolves.toBeUndefined();
      expect(reader.getContractInstance).toHaveBeenCalledTimes(1);
      await expect(validateContractIds(['C2'], reader)).rejects.toThrow(/string rpc error/);
    } finally {
      simSpy.mockRestore();
      latestSpy.mockRestore();
    }
  });

  it('exercises registryReader and reconcileRegistry error and repair branches', async () => {
    await prisma.reconcileMismatch.deleteMany();
    await prisma.receipt.deleteMany();
    await prisma.voucher.deleteMany();
    await prisma.service.deleteMany();
    await prisma.provider.deleteMany();

    const origContractId = env.REGISTRY_CONTRACT_ID;
    const simSpy = vi.spyOn(server, 'simulateTransaction');
    try {
      (env as { REGISTRY_CONTRACT_ID: string }).REGISTRY_CONTRACT_ID =
        'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M';
      simSpy.mockResolvedValue({
        id: '1',
        latestLedger: 10,
        result: { retval: nativeToScVal('val') },
      } as unknown as rpc.Api.SimulateTransactionResponse);
      await expect(registryReader.provider(CLINIC_A)).resolves.toBe('val');
      await expect(registryReader.services(CLINIC_A, [101])).resolves.toBe('val');
      await expect(registryReader.service(CLINIC_A, 101)).resolves.toBe('val');
    } finally {
      (env as { REGISTRY_CONTRACT_ID: string }).REGISTRY_CONTRACT_ID = origContractId;
      simSpy.mockRestore();
    }

    await prisma.provider.create({
      data: {
        address: CLINIC_A,
        name: 'Clinic A',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(),
      },
    });
    await prisma.provider.create({
      data: {
        address: CLINIC_B,
        name: 'Clinic B',
        country: 'KE',
        status: 'Active',
        registeredAt: new Date(),
        services: {
          create: [
            { id: `${CLINIC_B}:1`, code: 1, label: 'S1', price: '100', active: true },
            { id: `${CLINIC_B}:2`, code: 2, label: 'S2', price: '200', active: true },
            { id: `${CLINIC_B}:3`, code: 3, label: 'S3', price: '300', active: true },
          ],
        },
      },
    });

    const res1 = await reconcileRegistry({
      fix: true,
      read: {
        provider: async (address) => ({
          name: address === CLINIC_A ? 'Clinic A' : 'Clinic B',
          country: address === CLINIC_A ? 'NG' : 'KE',
          status: 'Active',
        }),
        services: async () => [
          { code: 1, label: 'S1 Updated', price: '150', active: true, available: false },
        ],
        service: async (_address, code) => {
          if (code === 2) return null;
          throw new Error('unreadable');
        },
      },
    });
    expect(res1).toEqual({ checked: 3, matched: 2, mismatched: 1, fixed: 1, errors: 2 });

    const res2 = await reconcileRegistry({
      read: {
        provider: async () => ({ name: 'Clinic B', country: 'KE', status: 'Active' }),
        services: async () => {
          throw new Error('batch read failed');
        },
        service: async () => null,
      },
    });
    expect(res2.errors).toBe(3);

    await prisma.reconcileMismatch.deleteMany();
    await prisma.service.deleteMany();
    await prisma.provider.deleteMany();
  });
});

describe('transactions route non-JSON data fallback', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns null data when stored event JSON is malformed', async () => {
    const hash = 'f'.repeat(64);
    await prisma.contractEvent.deleteMany({ where: { txHash: hash } });
    await prisma.contractEvent.create({
      data: {
        id: 'malformed-json-evt',
        contractId: env.VOUCHER_CONTRACT_ID,
        contract: 'voucher',
        name: 'voucher_created',
        ledger: 50,
        txHash: hash,
        closedAt: new Date(),
        data: '{not-valid-json',
      },
    });

    const res = await app.inject({ method: 'GET', url: `/transactions/${hash}/events` });
    expect(res.statusCode).toBe(200);
    expect(res.json().events[0].data).toBeNull();
    await prisma.contractEvent.deleteMany({ where: { txHash: hash } });
  });
});

describe('env, provider-metadata, and url-safety branch coverage', () => {
  it('covers env helper exports', () => {
    expect(getAllDeployments().length).toBeGreaterThanOrEqual(3);
    expect(deploymentIndexForContract(env.REGISTRY_CONTRACT_ID)).toBeTypeOf('number');
    expect(deploymentIndexForContract('C_UNKNOWN')).toBeUndefined();
    expect(contractName(env.REGISTRY_CONTRACT_ID)).toBe('registry');
    expect(contractName('C_UNKNOWN')).toBe('unknown');
    expect(contractIdsForType('registry')).toContain(env.REGISTRY_CONTRACT_ID);
    expect(contractIdsForType('voucher')).toContain(env.VOUCHER_CONTRACT_ID);
    expect(contractIdsForType('receipt')).toContain(env.RECEIPT_CONTRACT_ID);
    expect(parseRpcUrls('https://a.example, https://b.example', undefined)).toEqual([
      'https://a.example',
      'https://b.example',
    ]);
    expect(parseRpcUrls(undefined, 'https://single.example')).toEqual(['https://single.example']);
    expect(redactRpcUrl('https://user:pass@rpc.example/path?key=secret')).toBe(
      'https://***@rpc.example/path?key=secret',
    );
    expect(redactRpcUrl('not-a-url')).toBe('not-a-url');
  });

  it('covers provider-metadata redirect, 304, timeout, and permanent error branches', async () => {
    expect(isPermanentMetadataError('unsupported_scheme')).toBe(true);
    expect(isPermanentMetadataError('http_error')).toBe(false);
    expect(isPermanentMetadataError(null)).toBe(false);

    const resolveHost = async () => [{ address: '93.184.216.34', family: 4 }];

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () => new Response(null, { status: 302 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'fetch_failed' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://clinic.example/loop' },
          })) as unknown as typeof fetch,
      }),
    ).rejects.toThrow(new RegExp(`more than ${METADATA_MAX_REDIRECTS} redirects`));

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://[::1' },
          })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'fetch_failed' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () => new Response(null, { status: 304 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'http_error' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () => {
          throw new MetadataFetchError('fetch_failed', 'explicit');
        }) as unknown as typeof fetch,
      }),
    ).rejects.toThrow('explicit');

    const abortingStream = new ReadableStream<Uint8Array>({
      pull() {
        const err = new Error('body timeout');
        err.name = 'TimeoutError';
        return Promise.reject(err);
      },
    });
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () =>
          new Response(abortingStream, { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        allowPrivate: false,
        resolveHost,
        fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: 'invalid_json' });
  });

  it('covers url-safety IPv6, malformed, and resolver error branches', async () => {
    expect(isPrivateAddress('not-an-ip')).toBe(true);
    expect(isPrivateAddress('::')).toBe(true);
    expect(isPrivateAddress('::1')).toBe(true);
    expect(isPrivateAddress('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateAddress('::ffff:8.8.8.8')).toBe(false);
    expect(isPrivateAddress('::127.0.0.1')).toBe(true);
    expect(isPrivateAddress('fc00::1')).toBe(true);
    expect(isPrivateAddress('fe80::1%eth0')).toBe(true);
    expect(isPrivateAddress('ff02::1')).toBe(true);
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false);
    expect(isPrivateAddress('100.64.0.1')).toBe(true);
    expect(isPrivateAddress('192.0.2.1')).toBe(true);
    expect(isPrivateAddress('198.18.0.1')).toBe(true);
    expect(isPrivateAddress('198.51.100.1')).toBe(true);
    expect(isPrivateAddress('203.0.113.1')).toBe(true);
    expect(isPrivateAddress('224.0.0.1')).toBe(true);

    await expect(assertSafeDestination('not-a-url')).rejects.toBeInstanceOf(UnsafeDestinationError);
    await expect(assertSafeDestination('ftp://example.com/file')).rejects.toBeInstanceOf(
      UnsafeDestinationError,
    );
    await expect(
      assertSafeDestination('https://empty.example', { resolve: async () => [] }),
    ).rejects.toThrow(/no addresses/);
    await expect(
      assertSafeDestination('https://fail.example', {
        resolve: async () => {
          throw new Error('NXDOMAIN');
        },
      }),
    ).rejects.toThrow(/NXDOMAIN/);
  });

  it('covers stellar event decoders and snapshot validation errors', async () => {
    expect(asAmount(42)).toBe('42');
    expect(asAmount('100')).toBe('100');
    expect(() => asAmount(1.5)).toThrow(TypeError);
    expect(asId(7n)).toBe('7');
    expect(asId(8)).toBe('8');
    expect(asId('9')).toBe('9');
    expect(() => asId(null)).toThrow(TypeError);
    expect(asNumber(5n)).toBe(5);
    expect(asNumber(6)).toBe(6);
    expect(() => asNumber('6')).toThrow(TypeError);
    expect(asBoolean(true)).toBe(true);
    expect(asBoolean(1n)).toBe(true);
    expect(asBoolean(0n)).toBe(false);
    expect(asBoolean(1)).toBe(true);
    expect(asBoolean(0)).toBe(false);
    expect(asBoolean('true')).toBe(true);
    expect(asBoolean('false')).toBe(false);
    expect(() => asBoolean('maybe')).toThrow(TypeError);
    expect(asHex(new Uint8Array([0xab, 0xcd]))).toBe('abcd');
    expect(asHex('deadbeef')).toBe('deadbeef');
    expect(() => asHex(123)).toThrow(TypeError);

    await expect(importSnapshot(null as never)).rejects.toThrow(/JSON object/);
    await expect(importSnapshot({ version: 999 } as never)).rejects.toThrow(/Unsupported snapshot/);
    await expect(importSnapshot({ version: 1 } as never)).rejects.toThrow(/missing its tables/);
    await expect(importSnapshot({ version: 1, tables: {} } as never)).rejects.toThrow(
      /Snapshot table is missing/,
    );
    const emptyTables = Object.fromEntries(
      [
        'deployment',
        'provider',
        'service',
        'voucher',
        'attester',
        'receipt',
        'governanceEvent',
        'providerStatusChange',
        'servicePriceChange',
        'contractEvent',
        'failedEvent',
        'indexerState',
        'faucetDrip',
        'sponsor',
        'sponsorBudgetEvent',
        'sponsorMatch',
        'reconcileMismatch',
        'webhookDelivery',
        'dailyStat',
      ].map((t) => [t, []]),
    );
    await expect(
      importSnapshot({
        version: 1,
        exportedAt: new Date().toISOString(),
        tables: emptyTables,
        cursor: { id: 1, lastLedger: 10 },
      } as never),
    ).rejects.toThrow(/cursor does not match/);
  });
});

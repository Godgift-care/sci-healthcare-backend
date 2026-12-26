import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import {
  fetchProviderMetadata,
  isPermanentMetadataError,
  metadataFetchUrl,
  MetadataFetchError,
  parseProviderMetadata,
  providerMetadataStatusOf,
  providerMetadataErrorOf,
  refreshDueProviderMetadata,
  storedMetadataStatus,
} from '../lib/provider-metadata.js';

const PROVIDERS = [1, 2, 3].map((i) => `GMETADATAEXTRAPROVIDER${i}`.padEnd(56, String(i))) as [
  string,
  string,
  string,
];

async function cleanupProviders(): Promise<void> {
  await prisma.receipt.deleteMany({ where: { providerAddress: { in: PROVIDERS } } });
  await prisma.voucher.deleteMany({ where: { providerAddress: { in: PROVIDERS } } });
  await prisma.service.deleteMany({ where: { providerAddress: { in: PROVIDERS } } });
  await prisma.provider.deleteMany({ where: { address: { in: PROVIDERS } } });
}

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as FastifyBaseLogger;

const publicResolve = async () => [{ address: '93.184.216.34', family: 4 }];

beforeEach(cleanupProviders);

afterAll(async () => {
  await cleanupProviders();
  await prisma.$disconnect();
});

describe('provider metadata helpers extra', () => {
  it('classifies permanent errors and stored metadata states', () => {
    expect(isPermanentMetadataError(null)).toBe(false);
    expect(isPermanentMetadataError(undefined)).toBe(false);
    expect(isPermanentMetadataError('invalid_url')).toBe(true);
    expect(isPermanentMetadataError('timeout')).toBe(false);

    expect(storedMetadataStatus(null)).toBeNull();
    expect(storedMetadataStatus('ok')).toBe('ok');
    expect(storedMetadataStatus('mystery')).toBeNull();
    expect(
      providerMetadataStatusOf({ metadataUri: null, metadataStatus: null, metadata: null }),
    ).toBeNull();
    expect(
      providerMetadataStatusOf({ metadataUri: 'https://a', metadataStatus: null, metadata: null }),
    ).toBe('pending');
    expect(
      providerMetadataStatusOf({ metadataUri: 'https://a', metadataStatus: null, metadata: '{}' }),
    ).toBe('ok');
    expect(
      providerMetadataStatusOf({
        metadataUri: 'https://a',
        metadataStatus: 'mystery',
        metadata: '{}',
      }),
    ).toBe('ok');
    expect(providerMetadataErrorOf({ metadataError: null })).toBeNull();
    expect(providerMetadataErrorOf({ metadataError: 'timeout' })).toBe('timeout');
    expect(providerMetadataErrorOf({ metadataError: 'mystery' })).toBe('unknown');
  });

  it('normalises location/geo and strips unknown fields', () => {
    expect(parseProviderMetadata({ geo: { lat: 1, lng: 2 } })).toEqual({
      location: { lat: 1, lng: 2 },
    });
    expect(parseProviderMetadata({ location: { lat: 3, lng: 4 } })).toEqual({
      location: { lat: 3, lng: 4 },
    });
    expect(parseProviderMetadata({ name: ' Clinic ', extra: 'ignored' })).toEqual({
      name: 'Clinic',
    });
    expect(() => parseProviderMetadata({})).toThrow();
  });

  it('resolves IPFS gateway URLs and rejects malformed pointers', () => {
    expect(
      metadataFetchUrl(
        'ipfs://ipfs/QmCid/path one?x=1#frag',
        'https://gw.example/ipfs/',
      ).toString(),
    ).toBe('https://gw.example/ipfs/QmCid/path%20one');
    expect(metadataFetchUrl('ipfs://QmCid/a/b', 'https://gw.example').toString()).toBe(
      'https://gw.example/QmCid/a/b',
    );
    expect(() => metadataFetchUrl('https://[bad', 'https://gw.example')).toThrow(
      MetadataFetchError,
    );
    expect(() => metadataFetchUrl('ftp://example.com/file')).toThrow(
      /not supported; use http\(s\) or ipfs/,
    );
    expect(() => metadataFetchUrl('ipfs://', 'https://gw.example')).toThrow('no valid CID');
    expect(() => metadataFetchUrl('ipfs://QmCid//x', 'https://gw.example')).toThrow(
      'invalid document path',
    );
    expect(() => metadataFetchUrl('ipfs://QmCid', 'not-a-url')).toThrow('not a valid URL');
    expect(() => metadataFetchUrl('ipfs://QmCid', 'ftp://gw.example')).toThrow('must be http(s)');
  });

  it('maps destination, timeout, body and redirect failures to metadata error codes', async () => {
    await expect(
      fetchProviderMetadata('ftp://example.com/a', {
        fetchImpl: vi.fn() as unknown as typeof fetch,
        allowPrivate: false,
      }),
    ).rejects.toMatchObject({ code: 'unsupported_scheme' });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn() as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: async () => [{ address: '10.0.0.1', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'fetch_failed', message: expect.stringContaining('refused') });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(async () => {
          throw Object.assign(new Error('timeout'), { name: 'AbortError' });
        }) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(async () => {
          throw new Error('connect failed');
        }) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toMatchObject({ code: 'fetch_failed' });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(
          async () => new Response(null, { status: 302 }),
        ) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow('302 without a Location');

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(
          async () => new Response(null, { status: 304 }),
        ) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow('304 without a conditional request');

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(
          async () => new Response(null, { status: 304 }),
        ) as unknown as typeof fetch,
        ifNoneMatch: 'etag-old',
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).resolves.toEqual({ metadata: null, etag: 'etag-old', notModified: true });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(
          async () => new Response(null, { status: 200 }),
        ) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toMatchObject({ code: 'invalid_json' });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(
          async () => new Response('{}\nnot-json', { status: 200 }),
        ) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toMatchObject({ code: 'invalid_json' });

    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(
          async () => new Response(JSON.stringify({ unknown: 1 }), { status: 200 }),
        ) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toMatchObject({ code: 'invalid_document' });

    const badBody = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            throw Object.assign(new Error('read timeout'), { name: 'AbortError' });
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response;
    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(async () => badBody) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    const genericReadError = {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: {
        getReader: () => ({
          read: async () => {
            throw new Error('stream broke');
          },
          cancel: async () => undefined,
        }),
      },
    } as unknown as Response;
    await expect(
      fetchProviderMetadata('https://clinic.example/a', {
        fetchImpl: vi.fn(async () => genericReadError) as unknown as typeof fetch,
        allowPrivate: false,
        resolveHost: publicResolve,
      }),
    ).rejects.toThrow('stream broke');
  });

  it('refreshes due metadata with ETag, validation and non-MetadataFetchError failures', async () => {
    await prisma.provider.updateMany({
      where: { metadataUri: { not: null }, address: { notIn: PROVIDERS } },
      data: { metadataUri: null },
    });
    await prisma.provider.createMany({
      data: [
        {
          address: PROVIDERS[0],
          name: 'Unchanged',
          country: 'NG',
          status: 'Active',
          registeredAt: new Date(0),
          metadataUri: 'https://clinic.example/unchanged.json',
          metadataEtag: 'etag-1',
          metadataStatus: 'ok',
          metadata: JSON.stringify({ name: 'Cached' }),
          metadataFetchedAt: new Date(0),
        },
        {
          address: PROVIDERS[1],
          name: 'Fetched',
          country: 'NG',
          status: 'Active',
          registeredAt: new Date(0),
          metadataUri: 'https://clinic.example/fetched.json',
          metadataStatus: null,
          metadataFetchedAt: null,
        },
        {
          address: PROVIDERS[2],
          name: 'Rejected',
          country: 'NG',
          status: 'Active',
          registeredAt: new Date(0),
          metadataUri: 'https://rejected.invalid/metadata.json',
          metadataStatus: null,
          metadataFetchedAt: null,
        },
      ],
    });

    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('unchanged')) return new Response(null, { status: 304 });
      if (url.includes('fetched')) {
        return new Response(JSON.stringify({ name: 'Fresh' }), { status: 200 });
      }
      throw new Error('socket closed');
    }) as unknown as typeof fetch;

    const now = new Date('2026-12-22T00:00:00.000Z');
    const result = await refreshDueProviderMetadata({
      log,
      fetchImpl,
      now: () => now,
      timeoutMs: 1000,
      maxBytes: 1024,
      allowPrivate: false,
      resolveHost: async (hostname) => {
        if (hostname === 'rejected.invalid') throw new Error('dns refused');
        return publicResolve();
      },
      ipfsGatewayUrl: 'https://gw.example',
      refreshMs: 1,
    });
    expect(result).toEqual({ fetched: 1, unchanged: 1, rejected: 1 });
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'unknown', reason: expect.stringContaining('dns refused') }),
      'provider metadata ignored',
    );

    const unchanged = await prisma.provider.findUniqueOrThrow({
      where: { address: PROVIDERS[0] },
    });
    expect(unchanged.metadataEtag).toBe('etag-1');
    const fetched = await prisma.provider.findUniqueOrThrow({
      where: { address: PROVIDERS[1] },
    });
    expect(fetched.metadataStatus).toBe('ok');
    const rejected = await prisma.provider.findUniqueOrThrow({
      where: { address: PROVIDERS[2] },
    });
    expect(rejected.metadataStatus).toBe('failed');
    expect(rejected.metadataError).toBe('unknown');
  });
});

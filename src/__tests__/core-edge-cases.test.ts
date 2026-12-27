import { nativeToScVal } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import {
  MetadataFetchError,
  fetchProviderMetadata,
  isPermanentMetadataError,
  metadataFetchUrl,
  providerMetadataErrorOf,
  providerMetadataStatusOf,
  storedMetadataStatus,
} from '../lib/provider-metadata.js';
import { assertSafeDestination, isPrivateAddress } from '../lib/url-safety.js';
import { listFailed, serializeRaw, showFailed } from '../stellar/failed.js';

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as FastifyBaseLogger;

const fakeFetch = (impl: (...args: Parameters<typeof fetch>) => Promise<Response>) =>
  vi.fn(impl) as unknown as typeof fetch;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('provider metadata edge cases', () => {
  it('classifies permanent metadata errors and status helpers', () => {
    expect(isPermanentMetadataError('invalid_url')).toBe(true);
    expect(isPermanentMetadataError('timeout')).toBe(false);
    expect(isPermanentMetadataError(null)).toBe(false);
    expect(isPermanentMetadataError(undefined)).toBe(false);

    expect(
      providerMetadataStatusOf({ metadataUri: null, metadataStatus: null, metadata: null }),
    ).toBeNull();
    expect(
      providerMetadataStatusOf({
        metadataUri: 'https://x',
        metadataStatus: 'bogus',
        metadata: null,
      }),
    ).toBe('pending');
    expect(
      providerMetadataStatusOf({ metadataUri: 'https://x', metadataStatus: null, metadata: '{}' }),
    ).toBe('ok');

    expect(storedMetadataStatus('ok')).toBe('ok');
    expect(storedMetadataStatus('bogus')).toBeNull();
    expect(storedMetadataStatus(null)).toBeNull();

    expect(providerMetadataErrorOf({ metadataError: null })).toBeNull();
    expect(providerMetadataErrorOf({ metadataError: 'timeout' })).toBe('timeout');
    expect(providerMetadataErrorOf({ metadataError: 'surprise' })).toBe('unknown');
  });

  it('resolves ipfs URIs with the redundant prefix and rejects unsupported gateways', () => {
    const target = metadataFetchUrl('ipfs://ipfs/QmAbc/notes.json', 'https://gw.example/ipfs/');
    expect(target.toString()).toBe('https://gw.example/ipfs/QmAbc/notes.json');

    expect(() => metadataFetchUrl('ipfs://QmAbc/a.json', 'ftp://gw.example')).toThrow(
      'IPFS_GATEWAY_URL must be http(s)',
    );
    expect(() => metadataFetchUrl('ipfs://', 'https://gw.example')).toThrow(
      'ipfs URI has no valid CID',
    );
  });

  it('rethrows resolver failures and fetch errors with the documented codes', async () => {
    const fetchImpl = fakeFetch(async () => jsonResponse({ name: 'Clinic' }));

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl,
        allowPrivate: false,
        resolveHost: async () => {
          throw new Error('dns down');
        },
      }),
    ).rejects.toThrow('could not resolve clinic.example: dns down');

    const metadataError = new MetadataFetchError('http_error', 'boom');
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: fakeFetch(async () => {
          throw metadataError;
        }),
        allowPrivate: false,
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).rejects.toBe(metadataError);

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: fakeFetch(async () => {
          throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
        }),
        allowPrivate: false,
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: fakeFetch(async () => {
          throw new Error('socket closed');
        }),
        allowPrivate: false,
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      }),
    ).rejects.toMatchObject({ code: 'fetch_failed' });
  });

  it('handles 304 responses, empty bodies, and body stream failures', async () => {
    const opts = {
      allowPrivate: true,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    } as const;

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        ...opts,
        fetchImpl: fakeFetch(async () => new Response(null, { status: 304 })),
      }),
    ).rejects.toMatchObject({ code: 'http_error' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        ...opts,
        ifNoneMatch: '"v1"',
        fetchImpl: fakeFetch(async () => new Response(null, { status: 304 })),
      }),
    ).resolves.toEqual({ metadata: null, etag: '"v1"', notModified: true });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        ...opts,
        fetchImpl: fakeFetch(async () => new Response(null, { status: 200 })),
      }),
    ).rejects.toMatchObject({ code: 'invalid_json' });

    const streamFailure = (name: string): Response =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(Object.assign(new Error('stream failed'), { name }));
          },
        }),
        { status: 200 },
      );

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        ...opts,
        fetchImpl: fakeFetch(async () => streamFailure('AbortError')),
      }),
    ).rejects.toMatchObject({ code: 'timeout' });

    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        ...opts,
        fetchImpl: fakeFetch(async () => streamFailure('Error')),
      }),
    ).rejects.toThrow('stream failed');
  });

  it('passes refresh options through and records non-MetadataFetchError failures', async () => {
    const address = `G${'M'.repeat(55)}`;
    await prisma.provider.deleteMany({ where: { address } });
    await prisma.provider.create({
      data: {
        address,
        name: 'Metadata Failure Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(),
        metadataUri: 'https://clinic.example/meta.json',
      },
    });

    try {
      const { refreshDueProviderMetadata } = await import('../lib/provider-metadata.js');
      const result = await refreshDueProviderMetadata({
        log,
        timeoutMs: 250,
        maxBytes: 1024,
        fetchImpl: fakeFetch(
          async () =>
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error('offline'));
                },
              }),
              { status: 200 },
            ),
        ),
      });

      expect(result.rejected).toBeGreaterThanOrEqual(1);
      const row = await prisma.provider.findUniqueOrThrow({ where: { address } });
      expect(row.metadataStatus).toBe('failed');
      expect(row.metadataError).toBe('unknown');
    } finally {
      await prisma.provider.deleteMany({ where: { address } });
    }
  });
});

describe('url safety edge cases', () => {
  it('refuses every documented reserved IPv4 and IPv6 range', () => {
    for (const address of [
      '192.0.0.1',
      '192.0.2.1',
      '198.18.0.1',
      '198.19.255.255',
      '198.51.100.1',
      '203.0.113.1',
      '::ffff:192.0.2.1',
      '::192.0.2.1',
    ]) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
  });

  it('resolves hostnames through DNS when no resolver seam is supplied', async () => {
    await expect(assertSafeDestination('http://localhost:3000/hooks')).rejects.toThrow(
      /localhost: .* is a private/,
    );
  });
});

describe('failed event helpers', () => {
  const rawEvent = {
    id: 'failed-1',
    contractId: `C${'F'.repeat(55)}`,
    txHash: 'f'.repeat(64),
    ledger: 123,
    ledgerClosedAt: '2026-10-01T00:00:00Z',
    topic: [nativeToScVal('provider_registered', { type: 'symbol' })],
    value: nativeToScVal({ provider: `G${'F'.repeat(55)}` }),
  };

  beforeEach(async () => {
    await prisma.failedEvent.deleteMany();
  });

  afterAll(async () => {
    await prisma.failedEvent.deleteMany();
  });

  it('lists unresolved failures and shows one with decoded raw event', async () => {
    await prisma.failedEvent.create({
      data: {
        id: 'failed-1',
        name: 'provider_registered',
        ledger: 123,
        raw: serializeRaw(rawEvent as never),
        error: 'boom',
        attempts: 1,
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });
    await prisma.failedEvent.create({
      data: {
        id: 'failed-resolved',
        name: 'provider_registered',
        ledger: 124,
        raw: serializeRaw(rawEvent as never),
        error: 'boom',
        attempts: 1,
        resolvedAt: new Date(),
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });

    const rows = await listFailed();
    expect(rows.map((row) => row.id)).toEqual(['failed-1']);
    expect((await showFailed('failed-1'))?.decoded?.name).toBe('provider_registered');
    expect(await showFailed('failed-resolved')).toBeNull();
    expect(await showFailed('missing')).toBeNull();
  });
});

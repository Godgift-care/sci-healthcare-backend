import { nativeToScVal } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';

import {
  fetchProviderMetadata,
  isPermanentMetadataError,
  MetadataFetchError,
  metadataFetchUrl,
  providerMetadataErrorOf,
  providerMetadataStatusOf,
  storedMetadataStatus,
} from '../lib/provider-metadata.js';
import { isPrivateAddress } from '../lib/url-safety.js';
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

/**
 * Edge cases the happy-path suites do not reach: malformed scalar values,
 * unusual destination addresses and the failure side of the metadata fetch.
 * They are kept together so a branch that exists only for a bad input has an
 * explicit test rather than being inferred from a larger scenario.
 */

describe('event scalar coercions', () => {
  it('accepts every safe amount form and refuses a lossy one', () => {
    expect(asAmount(1n)).toBe('1');
    expect(asAmount('123')).toBe('123');
    expect(asAmount(42)).toBe('42');
    expect(() => asAmount(1.5)).toThrow(TypeError);
    expect(() => asAmount(true)).toThrow(TypeError);
  });

  it('accepts every id form and refuses anything else', () => {
    expect(asId(1n)).toBe('1');
    expect(asId(7)).toBe('7');
    expect(asId('abc')).toBe('abc');
    expect(() => asId(null)).toThrow(TypeError);
  });

  it('converts numbers only from bigint or number', () => {
    expect(asNumber(3n)).toBe(3);
    expect(asNumber(4)).toBe(4);
    expect(() => asNumber('5')).toThrow(TypeError);
  });

  it('reads booleans from every supported representation', () => {
    expect(asBoolean(true)).toBe(true);
    expect(asBoolean(false)).toBe(false);
    expect(asBoolean(1n)).toBe(true);
    expect(asBoolean(0n)).toBe(false);
    expect(asBoolean(1)).toBe(true);
    expect(asBoolean(0)).toBe(false);
    expect(asBoolean('true')).toBe(true);
    expect(asBoolean('false')).toBe(false);
    expect(() => asBoolean('yes')).toThrow(TypeError);
  });

  it('reads bytes from arrays, buffers and strings, and refuses the rest', () => {
    expect(asHex(new Uint8Array([1, 2]))).toBe('0102');
    expect(asHex(Buffer.from([3, 4]))).toBe('0304');
    expect(asHex('abcd')).toBe('abcd');
    expect(() => asHex(42)).toThrow(TypeError);
  });

  it('validates an address by its exact length', () => {
    expect(asAddress('G'.repeat(56))).toBe('G'.repeat(56));
    expect(() => asAddress('short')).toThrow(TypeError);
  });

  it('names status values from strings, discriminants, and falls back', () => {
    expect(providerStatusName('Active')).toBe('Active');
    expect(providerStatusName(1n)).toBe('Active');
    expect(providerStatusName(99)).toBe('Unknown');
    expect(voucherStatusName('Settled')).toBe('Settled');
    expect(voucherStatusName(3n)).toBe('Settled');
    expect(voucherStatusName(99)).toBe('Unknown');
    expect(() => providerStatusName(true)).toThrow(TypeError);
  });

  it('serialises bigint, bytes and dates for the event log', () => {
    const json = serialiseEventData({
      amount: 10n,
      ref: new Uint8Array([0xab]),
      at: new Date('2026-01-02T03:04:05Z'),
    });
    expect(JSON.parse(json)).toEqual({ amount: '10', ref: 'ab', at: '2026-01-02T03:04:05.000Z' });
  });

  it('formats a timestamp and bounds it through asNumber', () => {
    expect(asTimestamp(2n).toISOString()).toBe('1970-01-01T00:00:02.000Z');
    expect(() => asTimestamp('2')).toThrow(TypeError);
  });
});

describe('decodeEvent edge cases', () => {
  it('accepts a base64-encoded topic value', () => {
    const name = nativeToScVal('voucher_created', { type: 'symbol' }).toXDR('base64');
    const decoded = decodeEvent({
      id: 'evt',
      contractId: 'C1',
      ledger: 1,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      topic: [name],
      value: nativeToScVal({ voucher_id: 1n }),
    });
    expect(decoded).toMatchObject({ name: 'voucher_created', txHash: '', ledger: 1 });
    expect(decoded?.fields).toMatchObject({ voucher_id: 1n });
  });

  it('returns null without a string event name', () => {
    expect(
      decodeEvent({
        id: 'evt',
        contractId: 'C1',
        ledger: 1,
        ledgerClosedAt: '2026-01-01T00:00:00Z',
        topic: [],
        value: nativeToScVal({}),
      }),
    ).toBeNull();
  });

  it('ignores a scalar value and keeps a topic-only event', () => {
    const decoded = decodeEvent({
      id: 'evt',
      contractId: 'C1',
      ledger: 1,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
      topic: [nativeToScVal('initialized', { type: 'symbol' })],
      value: nativeToScVal(5),
    });
    expect(decoded?.fields).toEqual({});
  });
});

describe('destination address edge cases', () => {
  it.each([
    '1.2.3',
    '256.1.1.1',
    '1.2.3.4.5',
    ':::',
    '1::2::3',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7:8::9',
    '12345::',
    '::gggg',
    '::ffff:999.1.1.1',
    '::ffff:1.2.3',
    'fe80::1%eth0',
    '::0.0.0.1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '192.0.0.1',
    '192.0.2.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '100.64.0.1',
    '172.16.0.1',
    '::ffff:0:0',
  ])('refuses the unusual private or malformed address %s', (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it('allows a well-formed public IPv6 address', () => {
    expect(isPrivateAddress('2606:4700:4700::1111')).toBe(false);
    expect(isPrivateAddress('2001:4860:4860::8888')).toBe(false);
    expect(isPrivateAddress('1:2:3:4:5:6:7:8%eth0')).toBe(false);
    expect(isPrivateAddress('8.8.4.4')).toBe(false);
  });
});

describe('provider metadata edge cases', () => {
  it('derives the legacy status when the column is missing or unknown', () => {
    expect(
      providerMetadataStatusOf({ metadataUri: null, metadata: '{}', metadataStatus: null }),
    ).toBe('ok');
    expect(
      providerMetadataStatusOf({ metadataUri: 'https://x', metadata: null, metadataStatus: null }),
    ).toBe('pending');
    expect(
      providerMetadataStatusOf({ metadataUri: 'https://x', metadata: null, metadataStatus: 'odd' }),
    ).toBe('pending');
    expect(
      providerMetadataStatusOf({ metadataUri: null, metadata: null, metadataStatus: null }),
    ).toBe(null);
    expect(storedMetadataStatus(null)).toBeNull();
    expect(storedMetadataStatus('odd')).toBeNull();
    expect(storedMetadataStatus('failed')).toBe('failed');
  });

  it('serves an unknown error code as `unknown` and classifies permanence', () => {
    expect(providerMetadataErrorOf({ metadataError: null })).toBeNull();
    expect(providerMetadataErrorOf({ metadataError: 'odd' })).toBe('unknown');
    expect(providerMetadataErrorOf({ metadataError: 'invalid_url' })).toBe('invalid_url');
    expect(isPermanentMetadataError(null)).toBe(false);
    expect(isPermanentMetadataError(undefined)).toBe(false);
    expect(isPermanentMetadataError('invalid_url')).toBe(true);
    expect(isPermanentMetadataError('timeout')).toBe(false);
  });

  it('rejects an ipfs pointer with no CID after the redundant prefix', () => {
    expect(() => metadataFetchUrl('ipfs://ipfs/', 'https://gateway.example/ipfs')).toThrow(
      /no valid CID/,
    );
    expect(() => metadataFetchUrl('ipfs://bafyabc/../secret', 'https://gateway.example')).toThrow(
      /invalid document path/,
    );
  });

  it('resolves the redundant ipfs://ipfs/ prefix and validates the gateway', () => {
    const cid = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi';
    expect(metadataFetchUrl(`ipfs://ipfs/${cid}`, 'https://gateway.example/ipfs').toString()).toBe(
      `https://gateway.example/ipfs/${cid}`,
    );
    expect(() => metadataFetchUrl(`ipfs://${cid}`, 'ftp://gateway.example')).toThrow(
      /IPFS_GATEWAY_URL must be http/,
    );
    expect(() => metadataFetchUrl(`ipfs://${cid}`, 'not a url')).toThrow(/not a valid URL/);
  });

  it('refuses an unsolicited 304 and reports a conditional one as unchanged', async () => {
    const unsolicited = vi.fn(
      async () => new Response(null, { status: 304 }),
    ) as unknown as typeof fetch;
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: unsolicited,
        allowPrivate: true,
      }),
    ).rejects.toMatchObject({ code: 'http_error' });

    const conditional = vi.fn(
      async () => new Response(null, { status: 304 }),
    ) as unknown as typeof fetch;
    const result = await fetchProviderMetadata('https://clinic.example/meta.json', {
      fetchImpl: conditional,
      allowPrivate: true,
      ifNoneMatch: '"v1"',
    });
    expect(result).toEqual({ metadata: null, etag: '"v1"', notModified: true });
  });

  it('reports a non-timeout network failure and an empty body', async () => {
    const offline = vi.fn(async () => {
      throw new Error('socket closed');
    }) as unknown as typeof fetch;
    const alreadyClassified = vi.fn(async () => {
      throw new MetadataFetchError('http_error', 'upstream said no');
    }) as unknown as typeof fetch;
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: offline,
        allowPrivate: true,
      }),
    ).rejects.toMatchObject({
      code: 'fetch_failed',
      message: 'metadata fetch failed: socket closed',
    });
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: alreadyClassified,
        allowPrivate: true,
      }),
    ).rejects.toMatchObject({ code: 'http_error', message: 'upstream said no' });

    const empty = vi.fn(async () => new Response(null, { status: 200 })) as unknown as typeof fetch;
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: empty,
        allowPrivate: true,
      }),
    ).rejects.toMatchObject({ code: 'invalid_json' });
  });

  it('rejects a redirect with an unparseable Location', async () => {
    const redirect = vi.fn(
      async () => new Response(null, { status: 302, headers: { location: 'http://[bad' } }),
    ) as unknown as typeof fetch;
    await expect(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: redirect,
        allowPrivate: true,
      }),
    ).rejects.toMatchObject({ code: 'fetch_failed' });
  });
});

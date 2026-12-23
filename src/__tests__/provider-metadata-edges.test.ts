import { describe, expect, it } from 'vitest';

import {
  MetadataFetchError,
  fetchProviderMetadata,
  isPermanentMetadataError,
  metadataFetchUrl,
  providerMetadataErrorOf,
  providerMetadataStatusOf,
} from '../lib/provider-metadata.js';

async function rejectionOf(promise: Promise<unknown>): Promise<MetadataFetchError> {
  try {
    await promise;
    throw new Error('expected the promise to reject');
  } catch (err) {
    expect(err).toBeInstanceOf(MetadataFetchError);
    return err as MetadataFetchError;
  }
}

describe('metadata helper edge cases', () => {
  it('classifies permanent and transient error codes', () => {
    expect(isPermanentMetadataError('invalid_url')).toBe(true);
    expect(isPermanentMetadataError('timeout')).toBe(false);
    expect(isPermanentMetadataError(null)).toBe(false);
    expect(isPermanentMetadataError(undefined)).toBe(false);
  });

  it('falls back to the stored document for legacy metadata rows', () => {
    expect(
      providerMetadataStatusOf({ metadataUri: null, metadataStatus: null, metadata: null }),
    ).toBeNull();
    expect(
      providerMetadataStatusOf({
        metadataUri: 'https://x.test',
        metadataStatus: null,
        metadata: '{}',
      }),
    ).toBe('ok');
    expect(
      providerMetadataStatusOf({
        metadataUri: 'https://x.test',
        metadataStatus: null,
        metadata: null,
      }),
    ).toBe('pending');
  });

  it('maps an unknown stored error code to unknown', () => {
    expect(providerMetadataErrorOf({ metadataError: null })).toBeNull();
    expect(providerMetadataErrorOf({ metadataError: 'timeout' })).toBe('timeout');
    expect(providerMetadataErrorOf({ metadataError: 'not-real' })).toBe('unknown');
  });

  it('resolves ipfs paths and rejects invalid gateways', () => {
    expect(
      metadataFetchUrl(
        'ipfs://ipfs/bafy123/docs/a b.json?x=1#y',
        'https://gw.test/ipfs/',
      ).toString(),
    ).toBe('https://gw.test/ipfs/bafy123/docs/a%20b.json');
    expect(() => metadataFetchUrl('ipfs://bafy123', 'ftp://gw.test')).toThrow('must be http(s)');
    expect(() => metadataFetchUrl('ipfs://bafy123', 'not a url')).toThrow('not a valid URL');
    expect(() => metadataFetchUrl('ipfs://')).toThrow('no valid CID');
  });
});

describe('metadata fetch edge cases', () => {
  it('refuses an unsolicited 304 from a host', async () => {
    const fetchImpl = (async () => new Response(null, { status: 304 })) as typeof fetch;
    const err = await rejectionOf(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl,
        allowPrivate: true,
      }),
    );
    expect(err.code).toBe('http_error');
  });

  it('keeps the previous validator when a conditional 304 has no ETag', async () => {
    const fetchImpl = (async () => new Response(null, { status: 304 })) as typeof fetch;
    const result = await fetchProviderMetadata('https://clinic.example/meta.json', {
      fetchImpl,
      allowPrivate: true,
      ifNoneMatch: '"old"',
    });
    expect(result).toEqual({ metadata: null, etag: '"old"', notModified: true });
  });

  it('maps timeout and transport failures differently', async () => {
    const timeout = (async () => {
      throw Object.assign(new Error('slow'), { name: 'AbortError' });
    }) as typeof fetch;
    expect(
      (
        await rejectionOf(
          fetchProviderMetadata('https://clinic.example/meta.json', {
            fetchImpl: timeout,
            allowPrivate: true,
          }),
        )
      ).code,
    ).toBe('timeout');

    const fail = (async () => {
      throw new Error('connection reset');
    }) as typeof fetch;
    const err = await rejectionOf(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl: fail,
        allowPrivate: true,
      }),
    );
    expect(err.code).toBe('fetch_failed');
    expect(err.message).toContain('connection reset');
  });

  it('rejects a redirect with an unparseable Location', async () => {
    const fetchImpl = (async () =>
      new Response(null, { status: 302, headers: { location: 'http://[' } })) as typeof fetch;
    const err = await rejectionOf(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl,
        allowPrivate: true,
      }),
    );
    expect(err.message).toContain('Location is not a valid URL');
  });

  it('treats a response with no body as invalid JSON', async () => {
    const fetchImpl = (async () => new Response(null, { status: 200 })) as typeof fetch;
    const err = await rejectionOf(
      fetchProviderMetadata('https://clinic.example/meta.json', {
        fetchImpl,
        allowPrivate: true,
      }),
    );
    expect(err.code).toBe('invalid_json');
  });
});

import { Prisma } from '@prisma/client';
import { Keypair } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { API_DOCS } from '../lib/openapi.js';
import {
  providerOnboarding,
  verificationStatusOf,
  type OnboardingProviderRow,
} from '../lib/provider-onboarding.js';

let app: FastifyInstance;
let requestId = 0;
const created: string[] = [];

function newAddress(): string {
  const key = Keypair.random().publicKey();
  created.push(key);
  return key;
}

async function get(url: string) {
  const id = ++requestId;
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': `10.9.${(id >>> 8) & 255}.${id & 255}` },
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

function row(overrides: Partial<OnboardingProviderRow> = {}): OnboardingProviderRow {
  return {
    address: 'GBHOJCTZZHSEHJNSGQD7TIIH4XLLJE5GVFEC64PAXLFRLWR2ANV333OU',
    name: 'Kumasi Community Clinic',
    status: 'Pending',
    metadataUri: null,
    metadata: null,
    metadataStatus: null,
    metadataError: null,
    services: [{ active: true }],
    ...overrides,
  };
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterEach(async () => {
  vi.restoreAllMocks();
  const addresses = created.splice(0);
  if (addresses.length === 0) return;
  await prisma.service.deleteMany({ where: { providerAddress: { in: addresses } } });
  await prisma.provider.deleteMany({ where: { address: { in: addresses } } });
});

afterAll(async () => {
  await app.close();
});

describe('providerOnboarding (unit)', () => {
  it('maps every registry status, including an unrecognised one', () => {
    expect(verificationStatusOf('Active')).toBe('verified');
    expect(verificationStatusOf('Pending')).toBe('pending');
    expect(verificationStatusOf('Suspended')).toBe('suspended');
    expect(verificationStatusOf('Retired')).toBe('retired');
    expect(verificationStatusOf('SomethingElse')).toBe('unknown');
  });

  it('reports both required documents missing with ordered next steps', () => {
    const result = providerOnboarding(row({ services: [] }));
    expect(result.verified).toBe(false);
    expect(result.ready).toBe(false);
    expect(result.missingDocuments).toEqual(['metadata', 'services']);
    expect(result.documents.map((d) => [d.key, d.status, d.reason])).toEqual([
      ['metadata', 'missing', 'metadata_uri_missing'],
      ['services', 'missing', 'no_active_services'],
    ]);
    expect(result.nextSteps).toEqual([
      'Publish a clinic profile document (name, address, hours, phone or location) and announce its URI on chain.',
      'Publish at least one active service with a price in the registry.',
      'Wait for the registry administrator to verify the clinic (status must become Active).',
    ]);
  });

  it('distinguishes a pending document fetch from a missing URI', () => {
    const result = providerOnboarding(
      row({ metadataUri: 'https://clinic.example/metadata.json', metadataStatus: 'pending' }),
    );
    expect(result.missingDocuments).toEqual(['metadata']);
    expect(result.documents[0]).toMatchObject({
      status: 'missing',
      reason: 'metadata_fetch_pending',
    });
    expect(result.nextSteps[0]).toBe(
      'Wait for the indexer to fetch and validate the clinic profile document.',
    );
  });

  it('reports a rejected metadata fetch with its short error code', () => {
    const result = providerOnboarding(
      row({
        metadataUri: 'ftp://clinic.example/metadata.json',
        metadataStatus: 'failed',
        metadataError: 'unsupported_scheme',
      }),
    );
    expect(result.ready).toBe(false);
    expect(result.documents[0]).toMatchObject({
      status: 'failed',
      reason: 'unsupported_scheme',
    });
    expect(result.nextSteps[0]).toBe(
      'Fix the clinic profile document (unsupported_scheme) and publish a valid document at the metadata URI.',
    );
  });

  it('treats a corrupt cached document as failed rather than received', () => {
    const result = providerOnboarding(
      row({
        metadataUri: 'https://clinic.example/metadata.json',
        metadata: '{not json',
        metadataStatus: 'ok',
      }),
    );
    expect(result.documents[0]).toMatchObject({ status: 'failed', reason: 'invalid_document' });
    expect(result.missingDocuments).toEqual(['metadata']);
  });

  it('ignores delisted services when checking the service catalogue', () => {
    const result = providerOnboarding(row({ services: [{ active: false }, { active: false }] }));
    expect(result.documents[1]).toMatchObject({
      status: 'missing',
      reason: 'no_active_services',
    });
  });

  it('gives a verified clinic with all documents no missing items or next steps', () => {
    const result = providerOnboarding(
      row({
        status: 'Active',
        metadataUri: 'https://clinic.example/metadata.json',
        metadata: JSON.stringify({ name: 'Kumasi Community Clinic' }),
        metadataStatus: 'ok',
      }),
    );
    expect(result.verified).toBe(true);
    expect(result.ready).toBe(true);
    expect(result.missingDocuments).toEqual([]);
    expect(result.documents.map((d) => [d.key, d.status, d.reason])).toEqual([
      ['metadata', 'received', null],
      ['services', 'received', null],
    ]);
    expect(result.nextSteps).toEqual([]);
  });

  it('asks only for verification when a pending clinic has every document', () => {
    const result = providerOnboarding(
      row({
        metadataUri: 'https://clinic.example/metadata.json',
        metadata: JSON.stringify({ phone: '+233300000000' }),
        metadataStatus: 'ok',
      }),
    );
    expect(result.verified).toBe(false);
    expect(result.ready).toBe(false);
    expect(result.missingDocuments).toEqual([]);
    expect(result.nextSteps).toEqual([
      'Wait for the registry administrator to verify the clinic (status must become Active).',
    ]);
  });

  it('gives suspended, retired and unknown clinics their own verification steps', () => {
    const suspended = providerOnboarding(row({ status: 'Suspended' }));
    const retired = providerOnboarding(row({ status: 'Retired' }));
    const unknown = providerOnboarding(row({ status: 'Unknown' }));
    expect(suspended.verificationStatus).toBe('suspended');
    expect(suspended.nextSteps.at(-1)).toContain('lift the suspension');
    expect(retired.verificationStatus).toBe('retired');
    expect(retired.nextSteps.at(-1)).toContain('Register a new provider');
    expect(unknown.verificationStatus).toBe('unknown');
    expect(unknown.nextSteps.at(-1)).toContain('Confirm the clinic');
  });
});

describe('GET /providers/:address/onboarding (#454)', () => {
  it('answers a ready, verified clinic with no next steps', async () => {
    const addr = newAddress();
    await prisma.provider.create({
      data: {
        address: addr,
        name: 'Ready Clinic',
        country: 'GH',
        status: 'Active',
        registeredAt: new Date('2026-01-08T10:00:00.000Z'),
        metadataUri: 'https://clinic.example/metadata.json',
        metadata: JSON.stringify({ name: 'Ready Clinic', phone: '+233300000000' }),
        metadataStatus: 'ok',
        services: {
          create: [
            {
              id: `${addr}:101`,
              code: 101,
              label: 'Outpatient consult',
              price: '33600000',
              active: true,
            },
          ],
        },
      },
    });

    const { status, body, headers } = await get(`/v1/providers/${addr}/onboarding`);
    expect(status).toBe(200);
    expect(body).toEqual({
      address: addr,
      name: 'Ready Clinic',
      status: 'Active',
      verificationStatus: 'verified',
      verified: true,
      ready: true,
      documents: [
        {
          key: 'metadata',
          label: 'Clinic profile document',
          status: 'received',
          reason: null,
        },
        { key: 'services', label: 'Service catalogue', status: 'received', reason: null },
      ],
      missingDocuments: [],
      nextSteps: [],
    });
    expect(headers['cache-control']).toBe('public, max-age=5, stale-while-revalidate=30');
    expect(headers['etag']).toMatch(/^W\/.+"$/);
    expect(Object.keys(body).sort()).toEqual(
      Object.keys(API_DOCS['GET /providers/{address}/onboarding']!.ok.example as object).sort(),
    );
  });

  it('answers a pending clinic with missing documents and clear next steps', async () => {
    const addr = newAddress();
    await prisma.provider.create({
      data: {
        address: addr,
        name: 'Kisumu Health Post',
        country: 'KE',
        status: 'Pending',
        registeredAt: new Date('2026-09-05T00:00:00.000Z'),
      },
    });

    const { status, body } = await get(`/v1/providers/${addr}/onboarding`);
    expect(status).toBe(200);
    expect(body).toEqual({
      ...(API_DOCS['GET /providers/{address}/onboarding']!.ok.example as object),
      address: addr,
    });
  });

  it('reports a failed metadata fetch and an inactive service catalogue', async () => {
    const addr = newAddress();
    await prisma.provider.create({
      data: {
        address: addr,
        name: 'Broken Link Clinic',
        country: 'NG',
        status: 'Pending',
        registeredAt: new Date('2026-01-08T10:00:00.000Z'),
        metadataUri: 'ftp://clinic.example/metadata.json',
        metadataStatus: 'failed',
        metadataError: 'unsupported_scheme',
        services: {
          create: [
            {
              id: `${addr}:101`,
              code: 101,
              label: 'Outpatient consult',
              price: '33600000',
              active: false,
            },
          ],
        },
      },
    });

    const { status, body } = await get(`/v1/providers/${addr}/onboarding`);
    expect(status).toBe(200);
    expect(body.ready).toBe(false);
    expect(body.missingDocuments).toEqual(['metadata', 'services']);
    expect(body.documents).toMatchObject([
      { key: 'metadata', status: 'failed', reason: 'unsupported_scheme' },
      { key: 'services', status: 'missing', reason: 'no_active_services' },
    ]);
    expect(body.nextSteps).toEqual([
      'Fix the clinic profile document (unsupported_scheme) and publish a valid document at the metadata URI.',
      'Publish at least one active service with a price in the registry.',
      'Wait for the registry administrator to verify the clinic (status must become Active).',
    ]);
  });

  it('reports suspended and retired providers without treating them as ready', async () => {
    for (const [status, expected] of [
      ['Suspended', 'suspended'],
      ['Retired', 'retired'],
    ] as const) {
      const addr = newAddress();
      await prisma.provider.create({
        data: {
          address: addr,
          name: 'Former Clinic',
          country: 'NG',
          status,
          registeredAt: new Date('2026-01-08T10:00:00.000Z'),
          metadataUri: 'https://clinic.example/metadata.json',
          metadata: JSON.stringify({ name: 'Former Clinic' }),
          metadataStatus: 'ok',
          services: {
            create: [
              {
                id: `${addr}:101`,
                code: 101,
                label: 'Outpatient consult',
                price: '33600000',
                active: true,
              },
            ],
          },
        },
      });

      const { status: code, body } = await get(`/v1/providers/${addr}/onboarding`);
      expect(code).toBe(200);
      expect(body.verificationStatus).toBe(expected);
      expect(body.verified).toBe(false);
      expect(body.ready).toBe(false);
      expect(body.missingDocuments).toEqual([]);
      expect(body.nextSteps).toHaveLength(1);
    }
  });

  it('rejects a malformed address with the house 400 envelope', async () => {
    const short = await get('/v1/providers/not-an-address/onboarding');
    expect(short.status).toBe(400);
    expect(short.body.error).toBe('invalid_query');
    expect(short.body.message).toBe('Invalid query parameters');
    expect(short.body.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: ['address'] })]),
    );
    expect(Object.keys(short.body).sort()).toEqual(
      Object.keys(
        API_DOCS['GET /providers/{address}/onboarding']!.errors!['400']!.example as object,
      ).sort(),
    );

    const badChecksum = await get(`/v1/providers/G${'A'.repeat(55)}/onboarding`);
    expect(badChecksum.status).toBe(400);
    expect(badChecksum.body.error).toBe('invalid_query');
    expect(badChecksum.body.details).toEqual([
      { code: 'custom', path: ['address'], message: 'must be a valid Stellar account address' },
    ]);
  });

  it('returns 404 provider_not_found for a valid but unknown address', async () => {
    const unknown = newAddress();
    const { status, body, headers } = await get(`/v1/providers/${unknown}/onboarding`);
    expect(status).toBe(404);
    expect(body).toMatchObject({
      error: 'provider_not_found',
      message: 'Provider not found',
    });
    expect(headers['cache-control']).toBe('no-store');
  });

  it('maps a database outage to 503 with Retry-After instead of crashing', async () => {
    const addr = newAddress();
    vi.spyOn(prisma.provider, 'findUnique').mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Prisma failed with code P1001', {
        code: 'P1001',
        clientVersion: '6.19.3',
      }),
    );

    const { status, body, headers } = await get(`/v1/providers/${addr}/onboarding`);
    expect(status).toBe(503);
    expect(body).toMatchObject({
      error: 'database_unavailable',
      message: 'Database is unavailable, retry in 5 seconds',
    });
    expect(headers['retry-after']).toBe('5');
  });

  it('serves the same body on the legacy alias with a deprecation header', async () => {
    const addr = newAddress();
    await prisma.provider.create({
      data: {
        address: addr,
        name: 'Alias Clinic',
        country: 'NG',
        status: 'Pending',
        registeredAt: new Date('2026-01-08T10:00:00.000Z'),
      },
    });

    const v1 = await get(`/v1/providers/${addr}/onboarding`);
    const legacy = await get(`/providers/${addr}/onboarding`);
    expect(legacy.status).toBe(200);
    expect(legacy.body).toEqual(v1.body);
    expect(legacy.headers['deprecation']).toBe('true');
    expect(legacy.headers['link']).toBe(
      `</v1/providers/${addr}/onboarding>; rel="successor-version"`,
    );
  });
});

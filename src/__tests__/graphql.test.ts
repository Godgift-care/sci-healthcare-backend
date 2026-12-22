import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

/**
 * `POST /vouchers/bulk` (#432) at the client edge, and the GraphQL endpoint
 * (#430) that mirrors the read routes. Both exist so a frontend can fetch a
 * set of vouchers, with their clinic and receipt, without a round trip per
 * id; the assertions below are about the shapes a client can rely on.
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'GraphQL Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date('2026-10-01T00:00:00.000Z'),
    },
  });
  await prisma.service.create({
    data: {
      id: `${CLINIC}:101`,
      code: 101,
      label: 'Outpatient consult',
      price: '15000000',
      provider: { connect: { address: CLINIC } },
    },
  });
  const createdAt = new Date('2026-11-01T00:00:00.000Z');
  for (const id of ['1', '2']) {
    await prisma.voucher.create({
      data: {
        id,
        seq: BigInt(id),
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '15000000',
        status: 'Settled',
        createdAt,
        expiresAt: new Date(createdAt.getTime() + 86_400_000),
      },
    });
    await prisma.receipt.create({
      data: {
        voucherId: id,
        providerAddress: CLINIC,
        beneficiaryRef: REF,
        serviceCode: 101,
        amount: '15000000',
        settledAt: new Date('2026-11-02T00:00:00.000Z'),
      },
    });
  }
});

async function graphql(
  query: string,
  variables?: Record<string, unknown>,
): Promise<{ statusCode: number; body: Record<string, unknown> }> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/graphql',
    payload: { query, ...(variables ? { variables } : {}) },
  });
  return { statusCode: res.statusCode, body: res.json() as Record<string, unknown> };
}

describe('POST /v1/graphql (#430)', () => {
  it('answers a nested voucher query in one round trip', async () => {
    const { statusCode, body } = await graphql(
      `
        query One($id: ID!) {
          voucher(id: $id, includeProvider: true, includeReceipt: true) {
            id
            status
            amountDisplay
            provider {
              address
              name
              country
            }
            receipt {
              voucherId
              amountDisplay
            }
          }
        }
      `,
      { id: '1' },
    );

    expect(statusCode).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({
      voucher: {
        id: '1',
        status: 'Settled',
        amountDisplay: '1.5000000',
        provider: { address: CLINIC, name: 'GraphQL Clinic', country: 'NG' },
        receipt: { voucherId: '1', amountDisplay: '1.5000000' },
      },
    });
  });

  it('answers many ids in request order, with null for an unknown id', async () => {
    const { body } = await graphql(`
      {
        vouchersByIds(ids: ["2", "missing", "1"]) {
          id
          serviceLabel
        }
      }
    `);
    expect(body.data).toEqual({
      vouchersByIds: [
        { id: '2', serviceLabel: 'Outpatient consult' },
        null,
        { id: '1', serviceLabel: 'Outpatient consult' },
      ],
    });
  });

  it('lists a page of vouchers with the REST filters', async () => {
    const { body } = await graphql(
      `{ vouchers(funder: "${FUNDER}", limit: 1) { total limit offset vouchers { id } } }`,
    );
    expect(body.data).toEqual({
      vouchers: { total: 2, limit: 1, offset: 0, vouchers: [{ id: '2' }] },
    });
  });

  it('refuses an unfiltered voucher list, as the REST route does', async () => {
    const { statusCode, body } =
      await graphql(`
        {
          vouchers {
            total
          }
        }
      `);
    expect(statusCode).toBe(200);
    expect(body.data).toBeNull();
    const errors = body.errors as { message: string; extensions?: { code?: string } }[];
    expect(errors[0]?.extensions?.code).toBe('filter_required');
  });

  it('rejects a malformed or invalid query with 400 invalid_query', async () => {
    const syntax = await graphql('{ voucher(id: "1" ');
    expect(syntax.statusCode).toBe(400);
    expect(syntax.body).toMatchObject({ error: 'invalid_query' });

    const unknown = await graphql('{ voucher(id: "1") { notAField } }');
    expect(unknown.statusCode).toBe(400);
    expect(unknown.body).toMatchObject({ error: 'invalid_query' });

    // There is no Mutation type at all, so the operation fails before any
    // resolver could write; GraphQL reports that as an execution error.
    const noMutation = await graphql('mutation { anything }');
    expect(noMutation.statusCode).toBe(200);
    expect(JSON.stringify(noMutation.body.errors)).toContain('mutation');
  });

  it('exposes providers and their services', async () => {
    const { body } = await graphql(`
      {
        providers(country: "ng") {
          total
          providers {
            address
            name
            services {
              code
              priceDisplay
            }
          }
        }
      }
    `);
    expect(body.data).toEqual({
      providers: {
        total: 1,
        providers: [
          {
            address: CLINIC,
            name: 'GraphQL Clinic',
            services: [{ code: 101, priceDisplay: '1.5000000' }],
          },
        ],
      },
    });
  });
});

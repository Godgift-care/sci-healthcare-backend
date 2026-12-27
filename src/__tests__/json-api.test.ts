import { Ajv } from 'ajv';
import { Keypair } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { negotiateJsonApi } from '../lib/json-api.js';

const CLINIC = Keypair.random().publicKey();
const FUNDER = Keypair.random().publicKey();
const TYPE = 'application/vnd.api+json';

/**
 * The structural rules of JSON:API 1.1 this server's documents have to meet.
 * Written for this test; it is not an official validator.
 */
const identifier = {
  type: 'object',
  required: ['type', 'id'],
  additionalProperties: false,
  properties: { type: { type: 'string' }, id: { type: 'string' } },
};
const resource = {
  type: 'object',
  required: ['type', 'id'],
  additionalProperties: false,
  properties: {
    type: { type: 'string' },
    id: { type: 'string' },
    attributes: {
      type: 'object',
      propertyNames: { not: { enum: ['id', 'type', 'relationships', 'links'] } },
    },
    relationships: {
      type: 'object',
      additionalProperties: {
        type: 'object',
        required: ['data'],
        properties: { data: { anyOf: [{ type: 'null' }, identifier] } },
      },
    },
  },
};
const ajv = new Ajv();
const validDocument = ajv.compile({
  oneOf: [
    {
      type: 'object',
      required: ['data'],
      additionalProperties: false,
      properties: {
        jsonapi: { type: 'object' },
        links: { type: 'object' },
        meta: { type: 'object' },
        data: { type: 'array', items: resource },
        included: { type: 'array', items: resource },
      },
    },
    {
      type: 'object',
      required: ['errors'],
      additionalProperties: false,
      properties: {
        jsonapi: { type: 'object' },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              status: { type: 'string' },
              code: { type: 'string' },
              detail: { type: 'string' },
              meta: { type: 'object' },
            },
            additionalProperties: false,
          },
        },
      },
    },
  ],
});

let app: FastifyInstance;
let client = 0;

async function get(url: string, headers: Record<string, string> = {}) {
  client += 1;
  return app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': `10.41.5.${client}`, ...headers },
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'JSON API Test Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date('2026-09-01T00:00:00Z'),
    },
  });
  for (const id of ['415001', '415002']) {
    await prisma.voucher.create({
      data: {
        id,
        funder: FUNDER,
        beneficiaryRef: 'a'.repeat(64),
        providerAddress: CLINIC,
        serviceCode: 1,
        amount: '30000000',
        status: 'Settled',
        createdAt: new Date('2026-10-01T00:00:00Z'),
        expiresAt: new Date('2026-11-01T00:00:00Z'),
      },
    });
  }
  await prisma.receipt.create({
    data: {
      voucherId: '415001',
      providerAddress: CLINIC,
      beneficiaryRef: 'a'.repeat(64),
      serviceCode: 1,
      amount: '30000000',
      settledAt: new Date('2026-10-02T00:00:00Z'),
    },
  });
});

afterAll(async () => {
  await prisma.receipt.deleteMany({ where: { providerAddress: CLINIC } });
  await prisma.voucher.deleteMany({ where: { providerAddress: CLINIC } });
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
  await app.close();
});

describe('JSON:API negotiation (#415)', () => {
  it.each([
    [undefined, 'default'],
    ['*/*', 'default'],
    ['application/json', 'default'],
    [TYPE, 'json-api'],
    [`${TYPE};profile="x"`, 'json-api'],
    [`application/json, ${TYPE};q=0.5`, 'default'],
    [`${TYPE};q=0`, 'default'],
    [`${TYPE};ext="bulk"`, 'not-acceptable'],
    [`${TYPE};charset=utf-8, ${TYPE}`, 'json-api'],
  ])('reads %s as %s', (accept, expected) => {
    expect(negotiateJsonApi(accept)).toBe(expected);
  });
});

describe('JSON:API collections (#415)', () => {
  it.each([
    `/v1/providers?country=NG`,
    `/v1/vouchers?funder=${FUNDER}&include=receipt,provider`,
    `/v1/receipts?provider=${CLINIC}`,
    `/v1/sponsors`,
  ])('serves a valid document for %s', async (url) => {
    const res = await get(url, { accept: TYPE });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe(TYPE);
    expect(res.headers.vary).toContain('Accept');
    validDocument(res.json());
    expect(validDocument.errors).toBeNull();
  });

  it('mirrors the default representation, including relationships and pagination', async () => {
    const url = `/v1/vouchers?funder=${FUNDER}&include=receipt,provider&limit=1`;
    const plain = (await get(url)).json();
    const doc = (await get(url, { accept: TYPE })).json();

    const row = plain.vouchers[0];
    const [first] = doc.data;
    const { id, receipt, provider, ...attributes } = row;
    expect(first.id).toBe(id);
    expect(first.attributes).toEqual(attributes);
    expect(first.relationships.provider.data).toEqual({ type: 'providers', id: CLINIC });
    const included = doc.included.find((r: { type: string }) => r.type === 'providers');
    const { address, ...providerAttributes } = provider;
    expect(included).toMatchObject({ id: address, attributes: providerAttributes });
    expect(first.relationships.receipt.data).toEqual(
      receipt ? { type: 'receipts', id: receipt.voucherId } : null,
    );

    expect(doc.meta.nextCursor).toBe(plain.nextCursor);
    expect(doc.links.next).toContain(`cursor=${plain.nextCursor}`);
    const second = (await get(doc.links.next, { accept: TYPE })).json();
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).not.toBe(first.id);
    expect(second.links.next).toBeNull();
  });

  it('leaves the default representation alone and keeps their validators apart', async () => {
    const url = `/v1/vouchers?funder=${FUNDER}`;
    const plain = await get(url);
    const jsonApi = await get(url, { accept: TYPE });
    expect(plain.headers['content-type']).toContain('application/json');
    expect(plain.json()).toHaveProperty('vouchers');
    expect(plain.headers.etag).not.toBe(jsonApi.headers.etag);

    const crossed = await get(url, {
      accept: TYPE,
      'if-none-match': String(plain.headers.etag),
    });
    expect(crossed.statusCode).toBe(200);
  });

  it('answers errors as an error document', async () => {
    const res = await get('/v1/vouchers', { accept: TYPE });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors[0]).toMatchObject({ status: '400', code: 'filter_required' });
    validDocument(res.json());
    expect(validDocument.errors).toBeNull();
  });

  it('refuses a fieldset that drops the id', async () => {
    const res = await get(`/v1/vouchers?funder=${FUNDER}&fields=status`, { accept: TYPE });
    expect(res.statusCode).toBe(400);
    expect(res.json().errors[0].code).toBe('fields_missing_id');
  });

  it('answers 406 for an unsupported media type parameter', async () => {
    const res = await get(`/v1/vouchers?funder=${FUNDER}`, { accept: `${TYPE};ext="bulk"` });
    expect(res.statusCode).toBe(406);
  });
});

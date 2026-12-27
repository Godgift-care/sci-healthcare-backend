import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { nextAvailableSlots, parseServiceHours } from '../lib/availability.js';
import { API_DOCS } from '../lib/openapi.js';

const PROVIDER = `G${'V'.repeat(55)}`;
const SUSPENDED = `G${'W'.repeat(55)}`;
const CAPACITY = `G${'X'.repeat(55)}`;
const UNLIMITED = `G${'Y'.repeat(55)}`;
const NO_SERVICES = `G${'Z'.repeat(55)}`;
const UNKNOWN = `G${'Q'.repeat(55)}`;
const DAY = 24 * 60 * 60 * 1000;
const FUNDER = `G${'F'.repeat(55)}`;

let app: FastifyInstance;
let clientId = 0;

async function get(url: string) {
  const id = ++clientId;
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': `10.${(id >>> 16) & 255}.${(id >>> 8) & 255}.${id & 255}` },
  });
  return { status: res.statusCode, body: res.json() };
}

async function cleanup() {
  const addresses = [PROVIDER, SUSPENDED, CAPACITY, UNLIMITED, NO_SERVICES];
  await prisma.voucher.deleteMany({ where: { providerAddress: { in: addresses } } });
  await prisma.service.deleteMany({ where: { providerAddress: { in: addresses } } });
  await prisma.provider.deleteMany({ where: { address: { in: addresses } } });
}

async function createProvider(
  address: string,
  data: {
    status?: string;
    metadata?: unknown;
    capacity?: number | null;
    services?: { code: number; label: string; active?: boolean; available?: boolean }[];
  } = {},
) {
  await prisma.provider.create({
    data: {
      address,
      name: 'Availability Clinic',
      country: 'NG',
      status: data.status ?? 'Active',
      registeredAt: new Date('2026-01-01T00:00:00Z'),
      metadata: data.metadata === undefined ? null : JSON.stringify(data.metadata),
      capacity: data.capacity ?? null,
      services: {
        create: (data.services ?? [{ code: 101, label: 'Outpatient consult' }]).map((s) => ({
          id: `${address}:${s.code}`,
          code: s.code,
          label: s.label,
          price: '30000000',
          active: s.active ?? true,
          available: s.available ?? true,
        })),
      },
    },
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterEach(cleanup);

afterAll(async () => {
  await cleanup();
  await app.close();
});

describe('parseServiceHours (#487)', () => {
  it('normalises a per-day object with multiple ranges and closed days', () => {
    const schedule = parseServiceHours({
      mon: '08:00-12:00, 13:00-17:00',
      tue: '09:00-17:00',
      sun: 'closed',
    });
    expect(schedule?.mon).toEqual([
      { open: '08:00', close: '12:00' },
      { open: '13:00', close: '17:00' },
    ]);
    expect(schedule?.tue).toEqual([{ open: '09:00', close: '17:00' }]);
    expect(schedule?.sun).toEqual([]);
    expect(schedule?.wed).toEqual([]);
  });

  it('parses a summary string with day ranges and separate segments', () => {
    const schedule = parseServiceHours('Mon-Fri 09:00-17:00; Sat 09:00-13:00');
    for (const day of ['mon', 'tue', 'wed', 'thu', 'fri'] as const) {
      expect(schedule?.[day]).toEqual([{ open: '09:00', close: '17:00' }]);
    }
    expect(schedule?.sat).toEqual([{ open: '09:00', close: '13:00' }]);
    expect(schedule?.sun).toEqual([]);
  });

  it('parses day lists, full weekday names and 24/7', () => {
    const listed = parseServiceHours('Monday, Wednesday, Friday 08:00 to 16:00');
    expect(listed?.mon).toEqual([{ open: '08:00', close: '16:00' }]);
    expect(listed?.tue).toEqual([]);
    expect(listed?.wed).toEqual([{ open: '08:00', close: '16:00' }]);
    expect(listed?.fri).toEqual([{ open: '08:00', close: '16:00' }]);

    const always = parseServiceHours('24/7');
    for (const day of ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const) {
      expect(always?.[day]).toEqual([{ open: '00:00', close: '24:00' }]);
    }
  });

  it('returns null for missing or unparseable hours', () => {
    expect(parseServiceHours(undefined)).toBeNull();
    expect(parseServiceHours(null)).toBeNull();
    expect(parseServiceHours({ foo: '09:00-17:00' })).toBeNull();
    expect(parseServiceHours('call the clinic')).toBeNull();
    expect(parseServiceHours('Mon 18:00-08:00')).toBeNull();
  });

  it('skips invalid overnight ranges but keeps valid ones', () => {
    const schedule = parseServiceHours({ mon: '18:00-08:00, 09:00-12:00' });
    expect(schedule?.mon).toEqual([{ open: '09:00', close: '12:00' }]);
  });

  it('rejects invalid clock values and non-string day entries', () => {
    expect(parseServiceHours({ mon: '25:00-26:00' })?.mon).toEqual([]);
    expect(parseServiceHours({ mon: '09:60-17:00' })?.mon).toEqual([]);
    expect(parseServiceHours({ mon: '09:00-24:30' })?.mon).toEqual([]);
    expect(parseServiceHours({ mon: 42 as unknown as string })).toBeNull();
    expect(parseServiceHours({ mon: '   ' })?.mon).toEqual([]);
    expect(parseServiceHours({ mon: 'soon' })?.mon).toEqual([]);
    expect(parseServiceHours([] as unknown as Record<string, string>)).toBeNull();
  });

  it('ignores unrecognised text, day specs and closed segments', () => {
    expect(parseServiceHours('Mon 09:00-17:00 extra')).toBeNull();
    expect(parseServiceHours('Mon 25:00-26:00')).toBeNull();
    expect(parseServiceHours(', 09:00-17:00')).toBeNull();
    expect(parseServiceHours('Funday 09:00-17:00')).toBeNull();
    expect(parseServiceHours('Mon-Funday 09:00-17:00')).toBeNull();
    expect(parseServiceHours('Mon-Tue-Wed 09:00-17:00')).toBeNull();
    expect(parseServiceHours('09:00-17:00')).toBeNull();
    const withClosed = parseServiceHours('Mon 09:00-17:00; closed');
    expect(withClosed?.mon).toEqual([{ open: '09:00', close: '17:00' }]);
    expect(withClosed?.sun).toEqual([]);
  });
});

describe('nextAvailableSlots (#487)', () => {
  const schedule = parseServiceHours({
    mon: '08:00-12:00, 13:00-17:00',
    sat: '09:00-13:00',
  })!;

  it('skips past slots and splits ranges into slotMinutes windows', () => {
    const slots = nextAvailableSlots(schedule, {
      from: new Date('2026-12-21T10:15:00.000Z'),
      days: 1,
      limit: 3,
      slotMinutes: 60,
    });
    expect(slots).toEqual([
      { start: '2026-12-21T11:00:00.000Z', end: '2026-12-21T12:00:00.000Z' },
      { start: '2026-12-21T13:00:00.000Z', end: '2026-12-21T14:00:00.000Z' },
      { start: '2026-12-21T14:00:00.000Z', end: '2026-12-21T15:00:00.000Z' },
    ]);
  });

  it('respects the limit and searches across calendar days', () => {
    const slots = nextAvailableSlots(schedule, {
      from: new Date('2026-12-26T12:00:00.000Z'),
      days: 3,
      limit: 2,
      slotMinutes: 120,
    });
    // Saturday 12:00 leaves no full 2-hour slot; Sunday is closed; Monday opens.
    expect(slots).toEqual([
      { start: '2026-12-28T08:00:00.000Z', end: '2026-12-28T10:00:00.000Z' },
      { start: '2026-12-28T10:00:00.000Z', end: '2026-12-28T12:00:00.000Z' },
    ]);
  });

  it('returns no slots when the search window has no open hours', () => {
    expect(
      nextAvailableSlots(schedule, {
        from: new Date('2026-12-27T00:00:00.000Z'),
        days: 1,
        limit: 5,
        slotMinutes: 30,
      }),
    ).toEqual([]);
  });

  it('returns no slots for non-positive input', () => {
    for (const overrides of [{ days: 0 }, { limit: 0 }, { slotMinutes: 0 }]) {
      expect(
        nextAvailableSlots(schedule, {
          from: new Date('2026-12-21T00:00:00.000Z'),
          days: 1,
          limit: 5,
          slotMinutes: 30,
          ...overrides,
        }),
      ).toEqual([]);
    }
  });
});

describe('GET /v1/providers/:address/availability (#487)', () => {
  it('returns normalised hours, available services and the next slots', async () => {
    await createProvider(PROVIDER, {
      metadata: {
        hours: {
          mon: '08:00-12:00, 13:00-17:00',
          tue: '08:00-17:00',
          sun: 'closed',
        },
      },
      services: [
        { code: 101, label: 'Outpatient consult' },
        { code: 102, label: 'Paused service', available: false },
        { code: 103, label: 'Delisted service', active: false },
      ],
    });

    const { status, body } = await get(
      `/v1/providers/${PROVIDER}/availability?from=2026-12-21T10:15:00Z&days=1&limit=2&slotMinutes=30`,
    );
    expect(status).toBe(200);
    expect(body).toMatchObject({
      providerAddress: PROVIDER,
      name: 'Availability Clinic',
      status: 'Active',
      timezone: 'UTC',
      acceptingVouchers: true,
      services: [{ code: 101, label: 'Outpatient consult' }],
    });
    expect(body.serviceHours.mon).toEqual([
      { open: '08:00', close: '12:00' },
      { open: '13:00', close: '17:00' },
    ]);
    expect(body.serviceHours.sun).toEqual([]);
    expect(body.nextAvailableSlots).toEqual([
      { start: '2026-12-21T10:30:00.000Z', end: '2026-12-21T11:00:00.000Z' },
      { start: '2026-12-21T11:00:00.000Z', end: '2026-12-21T11:30:00.000Z' },
    ]);
  });

  it('accepts summary-string hours and carries them to the next open day', async () => {
    await createProvider(SUSPENDED, {
      status: 'Active',
      metadata: { hours: 'Mon-Fri 09:00-17:00; Sat 09:00-13:00' },
    });

    const { status, body } = await get(
      `/v1/providers/${SUSPENDED}/availability?from=2026-12-26T13:00:00Z&days=3&limit=1`,
    );
    expect(status).toBe(200);
    expect(body.nextAvailableSlots).toEqual([
      { start: '2026-12-28T09:00:00.000Z', end: '2026-12-28T09:30:00.000Z' },
    ]);
  });

  it('returns null hours and no slots when hours are missing', async () => {
    await createProvider(PROVIDER);
    const { status, body } = await get(
      `/v1/providers/${PROVIDER}/availability?from=2026-12-21T00:00:00Z`,
    );
    expect(status).toBe(200);
    expect(body.serviceHours).toBeNull();
    expect(body.nextAvailableSlots).toEqual([]);
    expect(body.acceptingVouchers).toBe(true);
  });

  it('defaults `from` to now when it is omitted', async () => {
    await createProvider(PROVIDER, { metadata: { hours: '24/7' } });
    const { status, body } = await get(`/v1/providers/${PROVIDER}/availability?limit=1`);
    expect(status).toBe(200);
    expect(body.nextAvailableSlots).toHaveLength(1);
    expect(Date.parse(body.nextAvailableSlots[0].start)).toBeGreaterThanOrEqual(Date.now() - 1000);
  });

  it('does not offer slots to a suspended provider', async () => {
    await createProvider(SUSPENDED, {
      status: 'Suspended',
      metadata: { hours: { mon: '09:00-17:00' } },
    });
    const { status, body } = await get(
      `/v1/providers/${SUSPENDED}/availability?from=2026-12-21T00:00:00Z`,
    );
    expect(status).toBe(200);
    expect(body.acceptingVouchers).toBe(false);
    expect(body.nextAvailableSlots).toEqual([]);
  });

  it('stops offering slots when the clinic is at capacity, but not when capacity is 0', async () => {
    await createProvider(CAPACITY, {
      capacity: 1,
      metadata: { hours: { mon: '09:00-17:00' } },
    });
    await createProvider(UNLIMITED, {
      capacity: 0,
      metadata: { hours: { mon: '09:00-17:00' } },
    });
    await prisma.voucher.create({
      data: {
        id: 'availability-open-voucher',
        funder: FUNDER,
        beneficiaryRef: 'a'.repeat(64),
        serviceCode: 101,
        amount: '30000000',
        status: 'Funded',
        createdAt: new Date('2026-12-01T00:00:00Z'),
        expiresAt: new Date(Date.now() + 30 * DAY),
        providerAddress: CAPACITY,
      },
    });

    const full = await get(`/v1/providers/${CAPACITY}/availability?from=2026-12-21T00:00:00Z`);
    expect(full.status).toBe(200);
    expect(full.body.acceptingVouchers).toBe(false);
    expect(full.body.nextAvailableSlots).toEqual([]);

    const unlimited = await get(
      `/v1/providers/${UNLIMITED}/availability?from=2026-12-21T00:00:00Z&limit=1`,
    );
    expect(unlimited.status).toBe(200);
    expect(unlimited.body.acceptingVouchers).toBe(true);
    expect(unlimited.body.nextAvailableSlots.length).toBe(1);
  });

  it('requires at least one active and available service', async () => {
    await createProvider(NO_SERVICES, {
      metadata: { hours: { mon: '09:00-17:00' } },
      services: [{ code: 101, label: 'Unavailable service', available: false }],
    });
    const { status, body } = await get(
      `/v1/providers/${NO_SERVICES}/availability?from=2026-12-21T00:00:00Z`,
    );
    expect(status).toBe(200);
    expect(body.acceptingVouchers).toBe(false);
    expect(body.services).toEqual([]);
    expect(body.nextAvailableSlots).toEqual([]);
  });

  it('answers 404 for an unknown clinic', async () => {
    const { status, body } = await get(`/v1/providers/${UNKNOWN}/availability`);
    expect(status).toBe(404);
    expect(body).toMatchObject({
      error: 'provider_not_found',
      message: 'Provider not found',
    });
  });

  it.each([
    'from=not-a-date',
    'days=0',
    'days=31',
    'limit=0',
    'limit=101',
    'slotMinutes=4',
    'slotMinutes=241',
  ])('answers 400 invalid_query for %s', async (query) => {
    await createProvider(PROVIDER, { metadata: { hours: { mon: '09:00-17:00' } } });
    const { status, body } = await get(`/v1/providers/${PROVIDER}/availability?${query}`);
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_query');
  });

  it('matches the documented response shape and is cacheable', async () => {
    await createProvider(PROVIDER, {
      metadata: { hours: { mon: '08:00-17:00' } },
    });
    const res = await app.inject({
      method: 'GET',
      url: `/v1/providers/${PROVIDER}/availability?from=2026-12-21T00:00:00Z`,
      headers: { 'x-forwarded-for': '198.51.100.77' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toContain('public');
    const documented = API_DOCS['GET /providers/{address}/availability']!.ok.example as Record<
      string,
      unknown
    >;
    expect(Object.keys(res.json()).sort()).toEqual(Object.keys(documented).sort());
    expect(Object.keys(res.json().serviceHours).sort()).toEqual(
      Object.keys(documented.serviceHours as object).sort(),
    );
  });
});

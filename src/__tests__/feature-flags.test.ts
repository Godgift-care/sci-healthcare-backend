import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { parseApiKeyHashes } from '../lib/api-keys.js';
import {
  createFeatureFlagContext,
  isFeatureEnabledForSubject,
  rolloutBucket,
  rolloutSubject,
} from '../lib/feature-flags.js';

const FLAG = 'test-gated-route';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  app.get(
    '/__test__/gated',
    { schema: { hide: true }, config: { featureFlag: FLAG } },
    async () => ({ ok: true }),
  );
  app.get(
    '/__test__/gated-limited',
    {
      schema: { hide: true },
      config: { featureFlag: FLAG, rateLimit: { max: 1, timeWindow: 60_000 } },
    },
    async () => ({ ok: true }),
  );
  app.get('/__test__/ungated', { schema: { hide: true } }, async () => ({ ok: true }));
  app.get('/__test__/probe', { schema: { hide: true } }, async (req) => ({
    subject: req.featureFlags?.subject,
    enabled: await req.featureFlags?.isEnabled(FLAG),
  }));
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await prisma.featureFlag.deleteMany();
});

function ip(id: number): string {
  return `10.88.${(id >>> 8) & 255}.${id & 255}`;
}

async function flag(
  url: string,
  options: { ip: string; apiKey?: string; acceptLanguage?: string },
) {
  return app.inject({
    method: 'GET',
    url,
    headers: {
      'x-forwarded-for': options.ip,
      ...(options.apiKey ? { 'x-api-key': options.apiKey } : {}),
      ...(options.acceptLanguage ? { 'accept-language': options.acceptLanguage } : {}),
    },
  });
}

describe('feature flag bucketing', () => {
  it('returns a stable bucket in 0-99', () => {
    for (let i = 0; i < 100; i += 1) {
      const bucket = rolloutBucket('checkout', `user-${i}`);
      expect(bucket).toBeGreaterThanOrEqual(0);
      expect(bucket).toBeLessThan(100);
      expect(rolloutBucket('checkout', `user-${i}`)).toBe(bucket);
    }
  });

  it('spreads subjects across buckets and keeps flag keys independent', () => {
    const buckets = new Set<number>();
    for (let i = 0; i < 1000; i += 1) buckets.add(rolloutBucket('flag-a', `user-${i}`));
    expect(buckets.size).toBeGreaterThan(90);

    const differentKeys = Array.from({ length: 50 }, (_, i) => i).filter(
      (i) => rolloutBucket('flag-a', `user-${i}`) !== rolloutBucket('flag-b', `user-${i}`),
    );
    expect(differentKeys.length).toBeGreaterThan(0);
  });

  it('treats disabled, zero, full, and partial rollouts correctly', () => {
    const subject = 'ip:203.0.113.9';
    const bucket = rolloutBucket('flag', subject);

    expect(
      isFeatureEnabledForSubject({ key: 'flag', enabled: false, rolloutPercentage: 100 }, subject),
    ).toBe(false);
    expect(
      isFeatureEnabledForSubject({ key: 'flag', enabled: true, rolloutPercentage: 0 }, subject),
    ).toBe(false);
    expect(
      isFeatureEnabledForSubject({ key: 'flag', enabled: true, rolloutPercentage: 100 }, subject),
    ).toBe(true);
    expect(
      isFeatureEnabledForSubject({ key: 'flag', enabled: true, rolloutPercentage: -5 }, subject),
    ).toBe(false);
    expect(
      isFeatureEnabledForSubject({ key: 'flag', enabled: true, rolloutPercentage: 150 }, subject),
    ).toBe(true);
    expect(
      isFeatureEnabledForSubject(
        { key: 'flag', enabled: true, rolloutPercentage: bucket },
        subject,
      ),
    ).toBe(false);
    expect(
      isFeatureEnabledForSubject(
        { key: 'flag', enabled: true, rolloutPercentage: bucket + 1 },
        subject,
      ),
    ).toBe(true);
  });

  it('uses the API key hash as the subject when present, else the client IP', () => {
    expect(rolloutSubject({ apiKeyId: 'abc123', ip: '203.0.113.9' })).toBe('api_key:abc123');
    expect(rolloutSubject({ apiKeyId: null, ip: '203.0.113.9' })).toBe('ip:203.0.113.9');
    expect(rolloutSubject({ apiKeyId: null })).toBe('ip:unknown');
  });
});

describe('request feature flag context', () => {
  it('loads lazily once per request and returns false for missing flags', async () => {
    const load = vi.fn(async () => [
      { key: 'half', enabled: true, rolloutPercentage: 50 },
      { key: 'off', enabled: false, rolloutPercentage: 100 },
    ]);
    const context = createFeatureFlagContext('ip:203.0.113.9', load);

    expect(load).not.toHaveBeenCalled();
    expect(await context.isEnabled('missing')).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    expect(await context.isEnabled('half')).toBe(rolloutBucket('half', 'ip:203.0.113.9') < 50);
    expect(await context.isEnabled('off')).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('fails closed when the flag lookup throws', async () => {
    const context = createFeatureFlagContext('ip:203.0.113.9', async () => {
      throw new Error('database is down');
    });
    expect(await context.isEnabled('anything')).toBe(false);
  });
});

describe('feature flag middleware', () => {
  it('serves ungated routes without querying flags', async () => {
    const query = vi.spyOn(prisma.featureFlag, 'findMany');
    const res = await flag('/__test__/ungated', { ip: ip(1) });

    expect(res.statusCode).toBe(200);
    expect(query).not.toHaveBeenCalled();
    query.mockRestore();
  });

  it('404s a gated route while no flag row exists', async () => {
    const res = await flag('/__test__/gated', { ip: ip(2) });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: 'route_not_found',
      message: 'Route GET /__test__/gated not found',
    });
  });

  it('404s a gated route when the flag is disabled even at 100 percent', async () => {
    await prisma.featureFlag.create({
      data: { key: FLAG, enabled: false, rolloutPercentage: 100 },
    });
    const res = await flag('/__test__/gated', { ip: ip(3) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('route_not_found');
  });

  it('serves a gated route at 100 percent and exposes the context to handlers', async () => {
    await prisma.featureFlag.create({
      data: { key: FLAG, enabled: true, rolloutPercentage: 100, description: 'all traffic' },
    });

    const gated = await flag('/__test__/gated', { ip: ip(4) });
    expect(gated.statusCode).toBe(200);
    expect(gated.json()).toEqual({ ok: true });

    const probe = await flag('/__test__/probe', { ip: ip(4) });
    expect(probe.statusCode).toBe(200);
    expect(probe.json()).toEqual({ subject: `ip:${ip(4)}`, enabled: true });
  });

  it('rolls a partial percentage out to a stable slice of traffic', async () => {
    await prisma.featureFlag.create({
      data: { key: FLAG, enabled: true, rolloutPercentage: 50 },
    });

    let allowed = 0;
    let blocked = 0;
    for (let i = 1; i <= 40; i += 1) {
      const res = await flag('/__test__/gated', { ip: ip(100 + i) });
      if (res.statusCode === 200) allowed += 1;
      else if (res.statusCode === 404) blocked += 1;
      else throw new Error(`unexpected status ${res.statusCode}`);
    }
    expect(allowed).toBeGreaterThan(0);
    expect(blocked).toBeGreaterThan(0);

    const first = await flag('/__test__/gated', { ip: ip(500) });
    const second = await flag('/__test__/gated', { ip: ip(500) });
    expect(second.statusCode).toBe(first.statusCode);
  });

  it('keeps an API key in the same bucket across IP addresses', async () => {
    await prisma.featureFlag.create({
      data: { key: FLAG, enabled: true, rolloutPercentage: 50 },
    });
    const apiKey = 'test-api-key-for-rate-limit-tests';
    const apiKeyId = parseApiKeyHashes(env.API_KEY_HASHES)[0]!.hash;
    const expectedAllowed = rolloutBucket(FLAG, `api_key:${apiKeyId}`) < 50;

    const a = await flag('/__test__/gated', { ip: ip(601), apiKey });
    const b = await flag('/__test__/gated', { ip: ip(602), apiKey });
    expect(a.statusCode).toBe(expectedAllowed ? 200 : 404);
    expect(b.statusCode).toBe(a.statusCode);
  });

  it('fails closed with 404 when the flag table cannot be read', async () => {
    vi.spyOn(prisma.featureFlag, 'findMany').mockRejectedValue(new Error('db down'));
    const res = await flag('/__test__/gated', { ip: ip(700) });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBe('route_not_found');
    vi.restoreAllMocks();
  });

  it('localises the hidden route message like an unknown route', async () => {
    const res = await flag('/__test__/gated', { ip: ip(701), acceptLanguage: 'fr' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: 'route_not_found',
      message: 'Route GET /__test__/gated introuvable',
    });
  });

  it('rate limits a gated route before checking its flag', async () => {
    const first = await flag('/__test__/gated-limited', { ip: ip(703) });
    const second = await flag('/__test__/gated-limited', { ip: ip(703) });
    expect(first.statusCode).toBe(404);
    expect(second.statusCode).toBe(429);
  });

  it('reads the flag table once per gated request', async () => {
    await prisma.featureFlag.create({
      data: { key: FLAG, enabled: true, rolloutPercentage: 100 },
    });
    const query = vi.spyOn(prisma.featureFlag, 'findMany');
    const res = await flag('/__test__/gated', { ip: ip(702) });
    expect(res.statusCode).toBe(200);
    expect(query).toHaveBeenCalledTimes(1);
    query.mockRestore();
  });
});

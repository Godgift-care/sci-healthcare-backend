import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { main, parseReconcileArgs, runReconcile } from '../scripts/reconcile.js';

const log = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as unknown as FastifyBaseLogger;

const voucherResult = {
  checked: 2,
  matched: 2,
  mismatched: 0,
  fixed: 0,
  errors: 0,
};
const providerResult = {
  checked: 1,
  matched: 1,
  mismatched: 0,
  fixed: 0,
  errors: 0,
};

beforeEach(async () => {
  await prisma.reconcileMismatch.deleteMany();
});

afterAll(async () => {
  await prisma.reconcileMismatch.deleteMany();
  await prisma.$disconnect();
});

describe('reconcile script', () => {
  it('parses flags and rejects an invalid sample', () => {
    expect(parseReconcileArgs([])).toEqual({
      fix: false,
      sample: 25,
      providers: true,
      vouchers: true,
    });
    expect(parseReconcileArgs(['--fix', '--sample', '100'])).toEqual({
      fix: true,
      sample: 100,
      providers: true,
      vouchers: true,
    });
    expect(parseReconcileArgs(['--repair', '--providers'])).toEqual({
      fix: true,
      sample: 25,
      providers: true,
      vouchers: false,
    });
    expect(parseReconcileArgs(['--vouchers'])).toEqual({
      fix: false,
      sample: 25,
      providers: false,
      vouchers: true,
    });
    expect(() => parseReconcileArgs(['--sample', '-1'])).toThrow('--sample');
    expect(() => parseReconcileArgs(['--sample', 'abc'])).toThrow('--sample');
    expect(() => parseReconcileArgs(['--unknown'])).toThrow();
  });

  it('runs vouchers and providers by default and returns success when clean', async () => {
    const reconcile = vi.fn(async () => voucherResult);
    const reconcileRegistry = vi.fn(async () => providerResult);
    const countMismatches = vi.fn(async () => 0);

    const { result, exitCode } = await runReconcile(
      parseReconcileArgs(['--fix', '--sample', '10']),
      {
        reconcile: reconcile as never,
        reconcileRegistry: reconcileRegistry as never,
        countMismatches,
        log,
      },
    );

    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ sample: 10, fix: true, log }));
    expect(reconcileRegistry).toHaveBeenCalledWith({ fix: true });
    expect(result).toEqual({ ...voucherResult, providers: providerResult, openMismatches: 0 });
    expect(exitCode).toBe(0);
    expect(countMismatches).toHaveBeenCalledWith({
      OR: [
        { kind: { in: ['field_mismatch', 'missing_on_chain'] } },
        { kind: { in: ['provider', 'service'] } },
      ],
    });
  });

  it('runs only the selected target and reports mismatches or provider errors', async () => {
    const reconcile = vi.fn(async () => voucherResult);
    const reconcileRegistry = vi.fn(async () => ({ ...providerResult, errors: 1 }));

    const providersOnly = await runReconcile(parseReconcileArgs(['--providers']), {
      reconcile: reconcile as never,
      reconcileRegistry: reconcileRegistry as never,
      countMismatches: async () => 0,
      log,
    });
    expect(reconcile).not.toHaveBeenCalled();
    expect(providersOnly.result.providers).toEqual({ ...providerResult, errors: 1 });
    expect(providersOnly.exitCode).toBe(2);

    reconcile.mockClear();
    reconcileRegistry.mockClear();
    const vouchersOnly = await runReconcile(parseReconcileArgs(['--vouchers']), {
      reconcile: reconcile as never,
      reconcileRegistry: reconcileRegistry as never,
      countMismatches: async () => 2,
      log,
    });
    expect(reconcileRegistry).not.toHaveBeenCalled();
    expect(vouchersOnly.result).not.toHaveProperty('providers');
    expect(vouchersOnly.exitCode).toBe(2);
  });

  it('counts open mismatches from the database and prints the JSON result', async () => {
    await prisma.reconcileMismatch.create({
      data: {
        voucherId: 'provider:GCLINIC',
        kind: 'provider',
        fields: '[]',
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });
    const output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const code = await main(['--providers'], {
        reconcileRegistry: (async () => providerResult) as never,
        log,
      });
      expect(code).toBe(2);
      expect(output).toHaveBeenCalledWith(
        JSON.stringify({ providers: providerResult, openMismatches: 1 }),
      );
    } finally {
      output.mockRestore();
    }
  });
});

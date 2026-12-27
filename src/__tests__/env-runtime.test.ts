import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { TEST_ENV_KEYS } from './env-runtime.helpers.js';

/**
 * Runtime environment parsing branches (#475): deployments, faucet, webhook
 * endpoints, and the startup failures that must stop a misconfigured process.
 * Each case reloads `env.ts` in isolation so a different `process.env` is
 * read from scratch.
 */

const PLACEHOLDER = 'C'.repeat(56);
const FAUCET = `CF${'A'.repeat(54)}`;
const REGISTRY_DEP = `CR${'B'.repeat(54)}`;
const VOUCHER_DEP = `CV${'C'.repeat(54)}`;
const OLD_DEP = `CO${'D'.repeat(54)}`;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(TEST_ENV_KEYS.map((key) => [key, process.env[key]]));
  vi.resetModules();
});

afterEach(() => {
  for (const key of TEST_ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.resetModules();
});

async function loadEnv() {
  return import('../env.js');
}

describe('environment runtime configuration', () => {
  it('loads deployments, a faucet id and per-endpoint webhooks', async () => {
    process.env.DEPLOYMENTS = JSON.stringify([
      { type: 'registry', contractId: REGISTRY_DEP, fromLedger: 1, toLedger: 50 },
      { type: 'voucher', contractId: VOUCHER_DEP, fromLedger: 51 },
    ]);
    process.env.FAUCET_CONTRACT_ID = FAUCET;
    process.env.WEBHOOK_ENDPOINTS = JSON.stringify([
      {
        url: 'https://partner.example/hooks',
        secret: 'partner-secret-0123456789',
        events: ['voucher_settled'],
        provider: PLACEHOLDER,
      },
    ]);

    const mod = await loadEnv();
    expect(mod.INDEXED_CONTRACTS).toContain(FAUCET);
    expect(mod.INDEXED_CONTRACTS).toContain(REGISTRY_DEP);
    expect(mod.INDEXED_CONTRACTS).toContain(VOUCHER_DEP);
    expect(mod.deploymentIndexForContract(REGISTRY_DEP)).toBe(0);
    expect(mod.deploymentIndexForContract(VOUCHER_DEP)).toBe(1);
    expect(mod.deploymentIndexForContract(OLD_DEP)).toBeUndefined();
    expect(mod.contractName(REGISTRY_DEP)).toBe('registry');
    expect(mod.contractName(OLD_DEP)).toBe('unknown');
    expect(mod.contractIdsForType('registry')).toContain(REGISTRY_DEP);
    expect(mod.contractIdsForType('voucher')).toContain(VOUCHER_DEP);
    expect(mod.contractIdsForType('receipt')).toContain(mod.env.RECEIPT_CONTRACT_ID);
    expect(mod.contractIdsForType('other' as never)).toEqual([]);
    expect(mod.WEBHOOK_ENDPOINTS).toHaveLength(1);
    expect(mod.WEBHOOK_ENDPOINTS[0]).toMatchObject({
      url: 'https://partner.example/hooks',
      secrets: ['partner-secret-0123456789'],
      events: ['voucher_settled'],
      provider: PLACEHOLDER,
    });
  });

  it('fails startup when the environment is invalid', async () => {
    process.env.DATABASE_URL = '';
    await expect(loadEnv()).rejects.toThrow(/Invalid environment configuration/);
  });

  it('fails startup on a network passphrase mismatch', async () => {
    process.env.STELLAR_NETWORK = 'public';
    await expect(loadEnv()).rejects.toThrow(/NETWORK_PASSPHRASE mismatch/);
  });

  it('fails startup when no RPC endpoint is configured', async () => {
    delete process.env.SOROBAN_RPC_URL;
    delete process.env.SOROBAN_RPC_URLS;
    await expect(loadEnv()).rejects.toThrow(/No Soroban RPC endpoint configured/);
  });

  it('fails startup on invalid RPC URLs and invalid DEPLOYMENTS JSON', async () => {
    process.env.SOROBAN_RPC_URLS = 'not a url';
    await expect(loadEnv()).rejects.toThrow(/invalid URL/);

    vi.resetModules();
    delete process.env.SOROBAN_RPC_URLS;
    process.env.SOROBAN_RPC_URL = 'http://localhost:8000/soroban/rpc';
    process.env.DEPLOYMENTS = '{not json';
    await expect(loadEnv()).rejects.toThrow(/Invalid DEPLOYMENTS JSON/);
  });
});

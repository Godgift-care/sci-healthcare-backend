import { afterEach, describe, expect, it, vi } from 'vitest';

const KEYS = [
  'DEPLOYMENTS',
  'REGISTRY_CONTRACT_ID',
  'VOUCHER_CONTRACT_ID',
  'RECEIPT_CONTRACT_ID',
  'STELLAR_NETWORK',
  'NETWORK_PASSPHRASE',
  'SOROBAN_RPC_URL',
  'SOROBAN_RPC_URLS',
  'WEBHOOK_URLS',
  'WEBHOOK_SECRET',
  'WEBHOOK_SECRETS',
  'WEBHOOK_ENDPOINTS',
  'CORS_ORIGIN',
  'API_KEY_HASHES',
] as const;

const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

const contractId = (seed: string): string => `C${seed}A`.padEnd(56, 'B');

async function loadEnv() {
  vi.resetModules();
  return import('../env.js');
}

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  vi.resetModules();
});

describe('deployment configuration (#279)', () => {
  it('parses historical deployments and resolves contract names and ids', async () => {
    const historicalRegistry = contractId('HISTREG');
    const historicalVoucher = contractId('HISTVOU');
    process.env.DEPLOYMENTS = JSON.stringify([
      {
        type: 'registry',
        contractId: historicalRegistry,
        fromLedger: 10,
        toLedger: 50,
      },
      { type: 'voucher', contractId: historicalVoucher, fromLedger: 10 },
    ]);

    const mod = await loadEnv();
    const deployments = mod.getAllDeployments();
    expect(deployments).toHaveLength(5);
    expect(deployments[0]).toMatchObject({ toLedger: 50 });
    expect(deployments[1]).not.toHaveProperty('toLedger');

    expect(mod.deploymentIndexForContract(historicalRegistry)).toBe(0);
    expect(mod.deploymentIndexForContract(process.env.REGISTRY_CONTRACT_ID!)).toBe(2);
    expect(mod.deploymentIndexForContract(contractId('MISSING'))).toBeUndefined();

    expect(mod.contractName(historicalRegistry)).toBe('registry');
    expect(mod.contractName(historicalVoucher)).toBe('voucher');
    expect(mod.contractName(contractId('MISSING'))).toBe('unknown');

    expect(mod.contractIdsForType('registry')).toEqual([
      process.env.REGISTRY_CONTRACT_ID,
      historicalRegistry,
    ]);
    expect(mod.contractIdsForType('voucher')).toEqual([
      process.env.VOUCHER_CONTRACT_ID,
      historicalVoucher,
    ]);
    expect(mod.contractIdsForType('receipt')).toEqual([process.env.RECEIPT_CONTRACT_ID]);
  });

  it('rejects malformed DEPLOYMENTS JSON', async () => {
    process.env.DEPLOYMENTS = '{not-json';
    await expect(loadEnv()).rejects.toThrow(/Invalid DEPLOYMENTS JSON/);
  });
});

describe('startup environment errors', () => {
  it('lists schema issues for an invalid environment', async () => {
    delete process.env.REGISTRY_CONTRACT_ID;
    await expect(loadEnv()).rejects.toThrow(/Invalid environment configuration/);
  });

  it('rejects a network passphrase that does not match the selected network', async () => {
    process.env.STELLAR_NETWORK = 'public';
    process.env.NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';
    await expect(loadEnv()).rejects.toThrow(/NETWORK_PASSPHRASE mismatch/);
  });

  it('rejects an environment with no Soroban RPC endpoint', async () => {
    delete process.env.SOROBAN_RPC_URL;
    delete process.env.SOROBAN_RPC_URLS;
    await expect(loadEnv()).rejects.toThrow(/No Soroban RPC endpoint configured/);
  });

  it('rejects an invalid flat WEBHOOK_URLS entry through the schema', async () => {
    const mod = await loadEnv();
    const result = mod.schema.safeParse({
      ...process.env,
      WEBHOOK_URLS: 'not-a-url',
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some((issue) => issue.path.includes('WEBHOOK_ENDPOINTS'))).toBe(
        true,
      );
    }
  });
});

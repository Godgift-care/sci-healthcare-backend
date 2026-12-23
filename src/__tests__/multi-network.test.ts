import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { registry } from '../lib/metrics.js';
import { collectEvents } from '../stellar/paging.js';
import { Indexer } from '../stellar/indexer.js';
import { buildMultiNetworkIndexer } from '../stellar/multi-network.js';
import {
  databaseUrlForSchema,
  indexedContractsOf,
  parseIndexerNetworks,
  type NetworkIndexerConfig,
} from '../stellar/networks.js';

vi.mock('../stellar/paging.js', () => ({
  collectEvents: vi.fn(),
}));

const contractId = (seed: string): string => `C${seed}`.padEnd(56, 'A');

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

const networksJson = JSON.stringify([
  {
    name: 'testnet',
    network: 'testnet',
    schema: 'testnet',
    rpcUrls: ['https://testnet-rpc.example'],
    registryContractId: contractId('TESTREG'),
    voucherContractId: contractId('TESTVOUCHER'),
    receiptContractId: contractId('TESTRECEIPT'),
    faucetContractId: contractId('TESTFAUCET'),
    startLedger: 10,
    pollMs: 2500,
  },
  {
    name: 'mainnet',
    network: 'public',
    schema: 'mainnet',
    rpcUrl: 'https://mainnet-rpc.example',
    registryContractId: contractId('MAINREG'),
    voucherContractId: contractId('MAINVOUCHER'),
    receiptContractId: contractId('MAINRECEIPT'),
    sponsorContractId: contractId('MAINSPONSOR'),
  },
]);

beforeEach(async () => {
  vi.mocked(collectEvents).mockReset();
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, lastLedger: 100 },
    update: {
      lastLedger: 100,
      leaseOwner: null,
      leaseExpiresAt: null,
      gap: false,
      gapOldestLedger: null,
      gapCursorLedger: null,
    },
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('multi-network indexer configuration (#441)', () => {
  it('derives isolated Postgres schemas and SQLite files per network', () => {
    expect(databaseUrlForSchema('postgresql://user:pass@host/db', 'mainnet')).toBe(
      'postgresql://user:pass@host/db?schema=mainnet',
    );
    expect(databaseUrlForSchema('file:./dev.db', 'testnet')).toBe('file:./dev.testnet.db');
    expect(databaseUrlForSchema('file:/tmp/data.sqlite?x=1', 'mainnet')).toBe(
      'file:/tmp/data.mainnet.sqlite?x=1',
    );
  });

  it('parses parallel networks with defaults and isolated schemas', () => {
    const networks = parseIndexerNetworks(networksJson, {
      databaseUrl: 'postgresql://localhost/sci',
      pollMs: 5000,
    });
    expect(networks).toHaveLength(2);
    expect(networks[0]).toMatchObject({
      name: 'testnet',
      network: 'testnet',
      schema: 'testnet',
      networkPassphrase: 'Test SDF Network ; September 2015',
      rpcUrls: ['https://testnet-rpc.example'],
      databaseUrl: 'postgresql://localhost/sci?schema=testnet',
      startLedger: 10,
      pollMs: 2500,
    });
    expect(networks[1]).toMatchObject({
      name: 'mainnet',
      network: 'public',
      schema: 'mainnet',
      networkPassphrase: 'Public Global Stellar Network ; September 2015',
      rpcUrls: ['https://mainnet-rpc.example'],
      databaseUrl: 'postgresql://localhost/sci?schema=mainnet',
      startLedger: 0,
      pollMs: 5000,
    });
    expect(indexedContractsOf(networks[0]!)).toContain(contractId('TESTFAUCET'));
    expect(
      indexedContractsOf(networks[0]!)?.filter((id) => id === contractId('TESTREG')),
    ).toHaveLength(1);
    expect(indexedContractsOf(networks[1]!)).toContain(contractId('MAINSPONSOR'));
  });

  it('rejects invalid networks, duplicate names and shared schemas', () => {
    const base = {
      name: 'testnet',
      network: 'testnet',
      rpcUrls: ['https://rpc.example'],
      registryContractId: contractId('REG'),
      voucherContractId: contractId('VOUCHER'),
      receiptContractId: contractId('RECEIPT'),
    };
    expect(parseIndexerNetworks('', { databaseUrl: 'file:./dev.db' })).toEqual([]);
    expect(() => parseIndexerNetworks('{oops', { databaseUrl: 'file:./dev.db' })).toThrow(
      /Invalid INDEXER_NETWORKS JSON/,
    );
    expect(() => parseIndexerNetworks('[]', { databaseUrl: 'file:./dev.db' })).toThrow();
    expect(() =>
      parseIndexerNetworks(JSON.stringify([{ ...base, rpcUrls: [] }]), {
        databaseUrl: 'file:./dev.db',
      }),
    ).toThrow(/rpcUrl/);
    expect(() =>
      parseIndexerNetworks(JSON.stringify([base, { ...base }]), {
        databaseUrl: 'file:./dev.db',
      }),
    ).toThrow(/duplicate name/);
    expect(() =>
      parseIndexerNetworks(JSON.stringify([base, { ...base, name: 'other', schema: 'testnet' }]), {
        databaseUrl: 'file:./dev.db',
      }),
    ).toThrow(/schema testnet is already used/);
  });

  it('builds one indexer per network and stops all of them', async () => {
    const networks = parseIndexerNetworks(networksJson, { databaseUrl: 'file:./dev.db' });
    const clients = networks.map(() => ({ $disconnect: vi.fn() }));
    const created: NetworkIndexerConfig[] = [];
    const group = buildMultiNetworkIndexer(fakeLog(), networks, {
      createDb: (config) => {
        created.push(config);
        return clients[created.length - 1] as never;
      },
      createRpc: () => ({
        getEvents: vi.fn(),
        getLatestLedger: vi.fn(),
        getHealth: vi.fn(),
      }),
    });
    const starts = group.indexers.map((indexer) =>
      vi.spyOn(indexer, 'start').mockResolvedValue(undefined),
    );

    await group.start();
    expect(starts.map((spy) => spy.mock.calls.length)).toEqual([1, 1]);
    expect(group.indexers).toHaveLength(2);
    expect(created.map((config) => config.schema)).toEqual(['testnet', 'mainnet']);
    expect(created[0]!.databaseUrl).toBe('file:./dev.testnet.db');

    await group.stop();
    expect(clients.map((client) => client.$disconnect.mock.calls.length)).toEqual([1, 1]);
  });

  it('subscribes to the configured contracts and records per-network lag', async () => {
    const customContract = contractId('CUSTOMREG');
    vi.mocked(collectEvents).mockResolvedValue({
      events: [],
      throughLedger: 150,
      hasMore: false,
    } as never);
    const rpcServer = {
      getHealth: vi.fn().mockResolvedValue({ oldestLedger: 1, latestLedger: 1000 }),
      getLatestLedger: vi.fn(),
      getEvents: vi.fn(),
    };
    const indexer = new Indexer(fakeLog(), {
      network: 'mainnet',
      contracts: [customContract],
      contractNames: { [customContract]: 'registry' },
      db: prisma,
      rpcServer: rpcServer as never,
      autoBackfill: false,
    });

    await indexer.tick();

    expect(collectEvents).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ contractIds: [customContract] }),
    );
    const metric = await registry.getSingleMetricAsString('indexer_network_lag_ledgers');
    expect(metric).toMatch(/indexer_network_lag_ledgers\{network="mainnet"\} 850/);
    expect(env.STELLAR_NETWORK).toBe('testnet');
  });
});

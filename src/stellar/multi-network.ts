import type { rpc } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';

import { createPrismaClient, prisma } from '../db.js';
import { env } from '../env.js';
import type { Indexer } from './indexer.js';
import { Indexer as NetworkIndexer } from './indexer.js';
import type { EventSource } from './paging.js';
import { indexedContractsOf, type NetworkIndexerConfig } from './networks.js';
import { createServer, FailoverRpcServer, RpcPool } from './rpc-pool.js';

export type MultiNetworkOptions = {
  /** Test seam: build the database client for a network config. */
  createDb?: (config: NetworkIndexerConfig) => typeof prisma;
  /** Test seam: build the RPC server for a network config. */
  createRpc?: (
    config: NetworkIndexerConfig,
  ) => Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getHealth'>;
  /** Optional archive source shared by automatic backfills. */
  archiveSource?: EventSource;
};

function childLogger(log: FastifyBaseLogger, network: string): FastifyBaseLogger {
  const candidate = log as FastifyBaseLogger & {
    child?: (bindings: Record<string, unknown>) => FastifyBaseLogger;
  };
  return typeof candidate.child === 'function' ? candidate.child({ network }) : log;
}

/**
 * Runs one Indexer per configured network in parallel (#441).
 *
 * Each instance has its own Prisma client pointed at an isolated schema (or
 * SQLite file), its own RPC pool and its own `IndexerState` lease row, so a
 * testnet stall cannot delay mainnet or advance its cursor. They share the
 * process, the logger and the Prometheus registry.
 */
export class MultiNetworkIndexer {
  readonly indexers: Indexer[];
  private readonly clients: (typeof prisma)[];
  private stopping: Promise<void> | null = null;

  constructor(
    readonly networks: readonly NetworkIndexerConfig[],
    indexers: Indexer[],
    clients: (typeof prisma)[],
  ) {
    this.indexers = indexers;
    this.clients = clients;
  }

  async start(): Promise<void> {
    await Promise.all(this.indexers.map((indexer) => indexer.start()));
  }

  stop(): Promise<void> {
    this.stopping ??= (async () => {
      await Promise.all(this.indexers.map((indexer) => indexer.stop()));
      await Promise.all(this.clients.map((client) => client.$disconnect()));
    })();
    return this.stopping;
  }
}

/** Builds the parallel indexers for a parsed `INDEXER_NETWORKS` list. */
export function buildMultiNetworkIndexer(
  log: FastifyBaseLogger,
  networks: readonly NetworkIndexerConfig[],
  opts: MultiNetworkOptions = {},
): MultiNetworkIndexer {
  const clients: (typeof prisma)[] = [];
  const indexers: Indexer[] = [];
  const archive = opts.archiveSource ?? archiveBackfillSource();

  for (const config of networks) {
    const db = opts.createDb
      ? opts.createDb(config)
      : (createPrismaClient(config.databaseUrl));
    clients.push(db);

    const rpcServer =
      opts.createRpc?.(config) ??
      new FailoverRpcServer(
        new RpcPool(config.rpcUrls, {
          maxFailures: env.SOROBAN_RPC_MAX_FAILURES,
          log: childLogger(log, config.name) as unknown as {
            info: (obj: object, msg: string) => void;
            warn: (obj: object, msg: string) => void;
          },
        }),
      );

    const contracts = indexedContractsOf(config);
    const contractNames: Record<string, string> = {
      [config.registryContractId]: 'registry',
      [config.voucherContractId]: 'voucher',
      [config.receiptContractId]: 'receipt',
      ...Object.fromEntries(config.deployments.map((d) => [d.contractId, d.type])),
      ...(config.faucetContractId ? { [config.faucetContractId]: 'faucet' } : {}),
      ...(config.sponsorContractId ? { [config.sponsorContractId]: 'sponsor' } : {}),
    };

    indexers.push(
      new NetworkIndexer(childLogger(log, config.name), {
        db,
        rpcServer,
        network: config.name,
        contracts,
        deployments: config.deployments,
        contractNames,
        ...(config.faucetContractId ? { faucetContractId: config.faucetContractId } : {}),
        ...(config.sponsorContractId ? { sponsorContractId: config.sponsorContractId } : {}),
        startLedger: config.startLedger,
        pollMs: config.pollMs,
        // Secondary networks keep the read model current; reconciliation and
        // provider metadata belong to the primary deployment's process.
        reconcileIntervalMs: 0,
        enableMetadataRefresh: false,
        ...(archive ? { backfillSource: archive } : {}),
      }),
    );
  }

  return new MultiNetworkIndexer(networks, indexers, clients);
}

/** Archive RPC reused for automatic backfills when configured. */
export function archiveBackfillSource(): EventSource | undefined {
  return env.INDEXER_ARCHIVE_RPC_URL ? createServer(env.INDEXER_ARCHIVE_RPC_URL) : undefined;
}

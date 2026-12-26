/**
 * Child process of `indexer-determinism.test.ts` (#420): replays the recorded
 * RPC pages into whatever database DATABASE_URL names and prints every read
 * model as one JSON document.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { rpc } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';

import { disconnect, prisma } from '../db.js';
import type { RecordedPage } from '../scripts/record-rpc-fixtures.js';
import { Indexer } from '../stellar/indexer.js';

const FIXTURES = path.resolve(fileURLToPath(import.meta.url), '../fixtures/rpc-replay');
const page = (name: string): RecordedPage =>
  JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as RecordedPage;

/** Stamped from this process's clock, so they describe the run, not the input. */
const WALL_CLOCK = new Set(['updatedAt', 'createdAt:Deployment', 'createdAt:WebhookDelivery']);

async function main(): Promise<void> {
  const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger;
  const fakeRpc = {
    getHealth: async () => ({ oldestLedger: 1, latestLedger: 105 }),
    getLatestLedger: async () => ({ sequence: 105 }),
    getEvents: async (opts: { cursor?: string }) =>
      opts.cursor === 'cursor-page-2'
        ? { events: [], latestLedger: 105 }
        : page(opts.cursor === 'cursor-page-1' ? 'page-2.json' : 'page-1.json').response,
  } as unknown as Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getHealth'>;

  await prisma.indexerState.create({ data: { id: 1, lastLedger: 99 } });
  const applied = await new Indexer(silent, { rpcServer: fakeRpc, pageSize: 3 }).tick();

  const models = {
    Provider: await prisma.provider.findMany(),
    Service: await prisma.service.findMany(),
    Voucher: await prisma.voucher.findMany(),
    Attester: await prisma.attester.findMany(),
    Receipt: await prisma.receipt.findMany(),
    GovernanceEvent: await prisma.governanceEvent.findMany(),
    ProviderStatusChange: await prisma.providerStatusChange.findMany(),
    ServicePriceChange: await prisma.servicePriceChange.findMany(),
    ContractEvent: await prisma.contractEvent.findMany(),
    FailedEvent: await prisma.failedEvent.findMany(),
    FaucetDrip: await prisma.faucetDrip.findMany(),
    Sponsor: await prisma.sponsor.findMany(),
    SponsorBudgetEvent: await prisma.sponsorBudgetEvent.findMany(),
    SponsorMatch: await prisma.sponsorMatch.findMany(),
    DailyStat: await prisma.dailyStat.findMany(),
    IndexerState: (await prisma.indexerState.findMany()).map(({ id, lastLedger }) => ({
      id,
      lastLedger,
    })),
  };

  const dump = Object.fromEntries(
    Object.entries(models).map(([model, rows]) => [
      model,
      rows
        .map((row) =>
          JSON.stringify(row, (key, value: unknown) => {
            if (WALL_CLOCK.has(key) || WALL_CLOCK.has(`${key}:${model}`)) return undefined;
            return typeof value === 'bigint' ? value.toString() : value;
          }),
        )
        .sort(),
    ]),
  );
  process.stdout.write(JSON.stringify({ applied, dump }));
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

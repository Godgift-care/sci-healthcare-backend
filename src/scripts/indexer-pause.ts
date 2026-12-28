import { disconnect, prisma } from '../db.js';
import { recordAdminAction } from '../lib/admin-audit.js';
import { recordIndexerPaused } from '../lib/metrics.js';

async function main(): Promise<void> {
  const state = await prisma.indexerState.findUnique({ where: { id: 1 } });
  if (!state)
    throw new Error('IndexerState does not exist; start the indexer once before pausing it');
  await prisma.indexerState.update({ where: { id: 1 }, data: { paused: true } });
  const actor = process.env.USER ?? null;
  await recordAdminAction(prisma, {
    action: 'pause',
    actor,
    target: 'indexer',
    details: { pausedAtLedger: state.lastLedger },
    ledger: state.lastLedger,
  });
  recordIndexerPaused(true);
  console.log(`Indexer paused at ledger ${state.lastLedger} (actor: ${actor})`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

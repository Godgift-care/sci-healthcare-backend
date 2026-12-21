import { disconnect, prisma } from '../db.js';
import { AUDIT_ACTIONS, recordAudit, resolveAuditActor } from '../lib/audit.js';
import { recordIndexerPaused } from '../lib/metrics.js';

async function main(): Promise<void> {
  const state = await prisma.indexerState.findUnique({ where: { id: 1 } });
  if (!state)
    throw new Error('IndexerState does not exist; start the indexer once before resuming it');
  const actor = resolveAuditActor();
  await prisma.$transaction(async (tx) => {
    await tx.indexerState.update({ where: { id: 1 }, data: { paused: false } });
    await recordAudit(
      {
        action: AUDIT_ACTIONS.INDEXER_RESUME,
        actor,
        target: 'indexer',
        details: { lastLedger: state.lastLedger, paused: false },
      },
      tx,
    );
  });
  recordIndexerPaused(false);
  console.log(`Indexer resumed at ledger ${state.lastLedger} (actor: ${actor})`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

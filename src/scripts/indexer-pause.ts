import { disconnect, prisma } from '../db.js';
import { recordAdminAction } from '../lib/admin-audit.js';
import { AUDIT_ACTIONS, recordAudit, resolveAuditActor } from '../lib/audit.js';
import { recordIndexerPaused } from '../lib/metrics.js';

async function main(): Promise<void> {
  const state = await prisma.indexerState.findUnique({ where: { id: 1 } });
  if (!state)
    throw new Error('IndexerState does not exist; start the indexer once before pausing it');
  const actor = resolveAuditActor();
  // The state change and both audit trails (#436 admin actions, #385
  // append-only log) commit together or not at all.
  await prisma.$transaction(async (tx) => {
    await tx.indexerState.update({ where: { id: 1 }, data: { paused: true } });
    await recordAdminAction(tx, {
      action: 'pause',
      actor,
      target: 'indexer',
      details: { pausedAtLedger: state.lastLedger },
      ledger: state.lastLedger,
    });
    await recordAudit(
      {
        action: AUDIT_ACTIONS.INDEXER_PAUSE,
        actor,
        target: 'indexer',
        details: { lastLedger: state.lastLedger, paused: true },
      },
      tx,
    );
  });
  recordIndexerPaused(true);
  // The actor is in both audit records; the console line stays stable for scripts.
  console.log(`Indexer paused at ledger ${state.lastLedger}`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

import { disconnect, prisma } from '../db.js';
import { recordAdminAction } from '../lib/admin-audit.js';
import { AUDIT_ACTIONS, recordAudit, resolveAuditActor } from '../lib/audit.js';
import { recordIndexerPaused } from '../lib/metrics.js';

async function main(): Promise<void> {
  const state = await prisma.indexerState.findUnique({ where: { id: 1 } });
  if (!state)
    throw new Error('IndexerState does not exist; start the indexer once before resuming it');
  const actor = resolveAuditActor();
  // The state change and both audit trails (#436 admin actions, #385
  // append-only log) commit together or not at all.
  await prisma.$transaction(async (tx) => {
    await tx.indexerState.update({ where: { id: 1 }, data: { paused: false } });
    await recordAdminAction(tx, {
      action: 'resume',
      actor,
      target: 'indexer',
      details: { resumedAtLedger: state.lastLedger },
      ledger: state.lastLedger,
    });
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
  // The actor is in both audit records; the console line stays stable for scripts.
  console.log(`Indexer resumed at ledger ${state.lastLedger}`);
}

main()
  .catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

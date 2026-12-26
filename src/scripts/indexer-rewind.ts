import { parseArgs } from 'node:util';

import { disconnect } from '../db.js';
import { rewindToCheckpoint } from '../lib/checkpoint.js';

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { name: { type: 'string' }, dir: { type: 'string' }, yes: { type: 'boolean' } },
  });
  if (!values.name) throw new Error('usage: indexer:rewind -- --name <name> [--dir <dir>] --yes');
  if (!values.yes) {
    throw new Error(
      'This replaces the whole read model, and re-indexing sends webhooks again. Re-run with --yes.',
    );
  }
  const { ledger } = await rewindToCheckpoint(values.name, values.dir);
  console.log(`Rewound to ledger ${ledger}; the indexer is paused (npm run indexer:resume)`);
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

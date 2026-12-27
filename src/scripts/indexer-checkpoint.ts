import { parseArgs } from 'node:util';

import { disconnect } from '../db.js';
import { createCheckpoint } from '../lib/checkpoint.js';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { name: { type: 'string' }, dir: { type: 'string' } } });
  if (!values.name) throw new Error('usage: indexer:checkpoint -- --name <name> [--dir <dir>]');
  const { file, ledger } = await createCheckpoint(values.name, values.dir);
  console.log(`Checkpoint "${values.name}" written to ${file} at ledger ${ledger}`);
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

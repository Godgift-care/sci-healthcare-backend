import { disconnect } from '../db.js';
import { listAuditEntries } from '../lib/audit.js';

/**
 * Lists audit-log entries for operators and incident review (#385).
 *
 * Usage: npm run audit:list -- [--action indexer.pause] [--actor alice]
 *        [--target indexer] [--limit 50] [--json]
 */
function parseArgs(argv: readonly string[]): {
  action?: string;
  actor?: string;
  target?: string;
  limit?: number;
  json: boolean;
} {
  const out: {
    action?: string;
    actor?: string;
    target?: string;
    limit?: number;
    json: boolean;
  } = { json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      out.json = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    if (arg === '--action') out.action = value;
    else if (arg === '--actor') out.actor = value;
    else if (arg === '--target') out.target = value;
    else if (arg === '--limit') out.limit = Number(value);
    else throw new Error(`Unknown argument: ${arg}`);
    i += 1;
  }
  if (out.limit !== undefined && (!Number.isInteger(out.limit) || out.limit < 1)) {
    throw new Error('--limit must be a positive integer');
  }
  return out;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const entries = await listAuditEntries({
    ...(opts.action !== undefined ? { action: opts.action } : {}),
    ...(opts.actor !== undefined ? { actor: opts.actor } : {}),
    ...(opts.target !== undefined ? { target: opts.target } : {}),
    ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
  });
  if (opts.json) {
    console.log(JSON.stringify(entries, null, 2));
    return;
  }
  if (entries.length === 0) {
    console.log('No audit entries found.');
    return;
  }
  for (const entry of entries) {
    const details = entry.details ? ` ${JSON.stringify(entry.details)}` : '';
    console.log(
      `${entry.createdAt}  ${entry.action}  actor=${entry.actor}  target=${entry.target ?? '-'}${details}`,
    );
  }
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => disconnect());

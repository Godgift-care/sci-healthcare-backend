import pino from 'pino';

import { disconnect } from '../db.js';
import { env } from '../env.js';
import { archiveContractEvents, purgeExpiredOperationalData } from '../lib/retention.js';

const log = pino({ level: env.LOG_LEVEL });

async function main(): Promise<void> {
  const result = await purgeExpiredOperationalData();
  const events = await archiveContractEvents();
  log.info({ ...result, events }, 'retention cleanup complete');
  console.log(JSON.stringify({ ...result, events }));
  await disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

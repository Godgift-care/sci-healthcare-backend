import { disconnect } from '../db.js';
import { createLogger } from '../lib/logger.js';
import {
  archiveContractEvents,
  purgeExpiredOperationalData,
} from '../lib/retention.js';

const log = createLogger();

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

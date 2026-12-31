import { disconnect, waitForDatabase } from '../db.js';

async function main(): Promise<void> {
  await waitForDatabase();
  await disconnect();
}

main().catch((err: unknown) => {
  // `reason` (set by DatabaseUnavailableError) is fixed text chosen by
  // Prisma's error code, never the raw error, so nothing from DATABASE_URL
  // reaches the deploy log.
  const reason = (err as { reason?: unknown } | null)?.reason;
  console.error(
    typeof reason === 'string'
      ? `Database availability check failed: ${reason}`
      : 'Database availability check failed',
  );
  process.exit(1);
});

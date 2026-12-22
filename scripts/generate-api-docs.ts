import { copyFile, writeFile } from 'node:fs/promises';

// The same complete, non-secret environment used by route tests means the
// generated document is deterministic and does not require a local deployment.
import '../test/env.js';
import { buildApp } from '../src/app.js';

/**
 * Generates the published API documentation inputs from the live route
 * schemas (#464).
 *
 * `openapi.json` is the contract every client reads; the static reference page
 * in `api-reference/index.html` renders it in the browser. Both files are
 * written together so the published site can never pair a new spec with a
 * stale copy.
 */
async function main(): Promise<void> {
  const app = await buildApp({ logger: false });
  try {
    await app.ready();
    const spec = `${JSON.stringify(app.swagger(), null, 2)}\n`;
    const rootSpec = new URL('../openapi.json', import.meta.url);
    await writeFile(rootSpec, spec, 'utf8');
    await copyFile(rootSpec, new URL('../api-reference/openapi.json', import.meta.url));
  } finally {
    await app.close();
  }
}

main().catch((error: unknown) => {
  console.error('Failed to generate API documentation:', error);
  process.exitCode = 1;
});

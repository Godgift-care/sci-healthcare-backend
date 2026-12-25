import { createApiKeyCredential } from '../src/lib/api-keys.js';

const name = process.argv[2];
const graceSeconds = process.argv[3] ? Number(process.argv[3]) : undefined;

if (!name || process.argv.length > 4) {
  console.error('Usage: npm run apikey:new -- <integrator-name> [grace-seconds]');
  process.exitCode = 1;
} else {
  try {
    const { key, hash } = createApiKeyCredential(name);
    let entry = `${name}:${hash}`;
    if (graceSeconds !== undefined && Number.isFinite(graceSeconds) && graceSeconds > 0) {
      const expiresAt = new Date(Date.now() + graceSeconds * 1000);
      entry = `${name}:${hash}:${expiresAt.toISOString()}`;
      console.log(`Expires at: ${expiresAt.toISOString()}`);
    }
    console.log(`API key (shown once): ${key}`);
    console.log(`API_KEY_HASHES entry: ${entry}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Could not generate API key');
    process.exitCode = 1;
  }
}

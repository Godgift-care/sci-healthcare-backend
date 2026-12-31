// Fails the build when a `node dist/...` entry point named in package.json
// was not emitted. From #329 to the fix, tsc wrote dist/src/index.js while
// `npm start` ran dist/index.js, and nothing noticed until the hosted API
// crash-looped on `npm run db:migrate`.
import { existsSync, readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const missing = [];
for (const [name, command] of Object.entries(pkg.scripts ?? {})) {
  for (const [, file] of command.matchAll(/\bnode\s+(dist\/[^\s&|;]+\.js)/g)) {
    if (!existsSync(file)) missing.push(`${name}: ${file}`);
  }
}
for (const asset of ['dist/fixtures/openapi-docs.json']) {
  if (!existsSync(asset)) missing.push(`runtime asset: ${asset}`);
}
if (missing.length > 0) {
  console.error(`Build is missing entry points package.json runs:\n  ${missing.join('\n  ')}`);
  process.exit(1);
}
console.log('dist entry points: all present');

import { readFile, writeFile } from 'node:fs/promises';

import { spliceErDiagrams } from '../src/lib/er-diagram.js';

/**
 * Regenerates the entity-relationship diagrams in `docs/database-schema.md`
 * from `prisma/schema.prisma` (#469). Only the section between the generated
 * markers is rewritten; the prose around it is hand-written.
 */
async function main(): Promise<void> {
  const schemaUrl = new URL('../prisma/schema.prisma', import.meta.url);
  const docUrl = new URL('../docs/database-schema.md', import.meta.url);
  const [schema, doc] = await Promise.all([readFile(schemaUrl, 'utf8'), readFile(docUrl, 'utf8')]);
  await writeFile(docUrl, spliceErDiagrams(doc, schema), 'utf8');
}

main().catch((error: unknown) => {
  console.error('Failed to update docs/database-schema.md:', error);
  process.exitCode = 1;
});

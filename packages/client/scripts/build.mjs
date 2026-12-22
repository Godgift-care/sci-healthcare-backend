import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The client package directory. */
const dir = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** Compiles one tsconfig project with the repository's TypeScript. */
function compile(project) {
  execFileSync('npx', ['tsc', '-p', resolve(dir, project)], {
    cwd: dir,
    stdio: 'inherit',
  });
}

compile('tsconfig.json');
compile('tsconfig.cjs.json');

// `require()` must load the CommonJS build, so the directory needs its own
// package type marker even though the package root is ESM.
writeFileSync(resolve(dir, 'dist', 'cjs', 'package.json'), '{\n  "type": "commonjs"\n}\n');

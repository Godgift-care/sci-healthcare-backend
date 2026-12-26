import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const pkg = JSON.parse(
  readFileSync(new URL('../../packages/client/package.json', import.meta.url), 'utf8'),
) as {
  name: string;
  license: string;
  repository?: { type?: string; url?: string; directory?: string };
  homepage?: string;
  bugs?: { url?: string };
  publishConfig?: { access?: string; provenance?: boolean };
  exports?: Record<string, unknown>;
  files?: string[];
  scripts?: Record<string, string>;
};

const gitignore = readFileSync(
  new URL('../../packages/client/.gitignore', import.meta.url),
  'utf8',
);

describe('@sci-healthcare/client package metadata (#229)', () => {
  it('declares where the package lives and where issues go', () => {
    expect(pkg.name).toBe('@sci-healthcare/client');
    expect(pkg.license).toBe('Apache-2.0');
    expect(pkg.repository).toEqual({
      type: 'git',
      url: 'git+https://github.com/Godgift-care/sci-healthcare-backend.git',
      directory: 'packages/client',
    });
    expect(pkg.homepage).toContain('github.com/Godgift-care/sci-healthcare-backend');
    expect(pkg.bugs?.url).toContain('/issues');
    expect(existsSync(new URL('../../packages/client/LICENSE', import.meta.url))).toBe(true);
  });

  it('publishes only built files, README and licence with public provenance', () => {
    expect(pkg.files).toEqual(['dist', 'README.md', 'LICENSE']);
    expect(pkg.publishConfig).toEqual({ access: 'public', provenance: true });
    expect(pkg.exports?.['.']).toEqual({
      types: './dist/index.d.ts',
      import: './dist/index.js',
      require: './dist/cjs/index.js',
      default: './dist/index.js',
    });
    expect(pkg.exports?.['./package.json']).toBe('./package.json');
  });

  it('builds both module formats and does not commit dist', () => {
    expect(pkg.scripts?.build).toBe('tsc -p tsconfig.json');
    expect(pkg.scripts?.['build:all']).toBe('node scripts/build.mjs');
    expect(existsSync(new URL('../../packages/client/scripts/build.mjs', import.meta.url))).toBe(
      true,
    );
    expect(gitignore).toMatch(/^dist\/$/m);
  });
});

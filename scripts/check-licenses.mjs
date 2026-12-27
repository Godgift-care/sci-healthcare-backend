#!/usr/bin/env node
/**
 * Dependency licence compliance check (#465).
 *
 * Reads every installed package from `node_modules` and fails when a package's
 * declared licence is GPL or AGPL. This project is Apache-2.0 (a permissive,
 * non-copyleft licence), and linking a GPL/AGPL dependency would impose
 * copyleft obligations on the whole service.
 *
 * The package list comes from `package-lock.json` so the check covers exactly
 * what `npm ci` installed, including nested and scoped packages. A package
 * that the lockfile lists but this platform did not install (an optional
 * dependency for another OS) is skipped.
 *
 * LGPL and GNU Lesser General Public License are not matched: the patterns
 * below anchor the licence name so `LGPL-3.0` does not look like `GPL-3.0`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const lockPath = join(root, 'package-lock.json');

/** Matches GPL/AGPL licence names and SPDX ids, never LGPL. */
const FORBIDDEN = /\b(?:A?GPL(?:-[0-9][0-9A-Za-z.+-]*)?|GNU (?:AFFERO )?GENERAL PUBLIC LICENSE)\b/i;

/**
 * True when a licence expression forces GPL/AGPL terms. A dual-licensed
 * expression with a permissive alternative (`MIT OR GPL-3.0`) is usable under
 * the permissive branch, so only expressions where every alternative is
 * forbidden are rejected.
 */
function isForbidden(expression) {
  const alternatives = expression.split(/\s+OR\s+/i);
  return alternatives.every((alternative) => FORBIDDEN.test(alternative));
}

function licenceStrings(pkg) {
  const raw = [];
  if (typeof pkg.license === 'string') raw.push(pkg.license);
  else if (pkg.license && typeof pkg.license.type === 'string') raw.push(pkg.license.type);
  if (Array.isArray(pkg.licenses)) {
    for (const entry of pkg.licenses) {
      if (typeof entry === 'string') raw.push(entry);
      else if (entry && typeof entry.type === 'string') raw.push(entry.type);
    }
  }
  return raw.map((value) => value.trim()).filter((value) => value !== '');
}

async function main() {
  const lock = JSON.parse(await readFile(lockPath, 'utf8'));
  const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : {};
  const installPaths = Object.keys(packages).filter((key) => key.startsWith('node_modules/'));

  const violations = [];
  const missing = [];
  let checked = 0;

  for (const key of installPaths) {
    const pkgPath = join(root, key, 'package.json');
    let pkg;
    try {
      pkg = JSON.parse(await readFile(pkgPath, 'utf8'));
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        missing.push(key);
        continue;
      }
      throw error;
    }
    checked += 1;
    const licences = licenceStrings(pkg);
    const bad = licences.filter((value) => isForbidden(value));
    if (bad.length > 0) {
      violations.push({
        name: pkg.name ?? packages[key].name ?? key,
        version: pkg.version ?? packages[key].version ?? '?',
        path: key,
        licences: bad,
      });
    }
  }

  if (violations.length > 0) {
    console.error(
      `Licence compliance check failed: ${violations.length} package(s) use a forbidden GPL/AGPL licence.`,
    );
    for (const v of violations) {
      console.error(`  - ${v.name}@${v.version} (${v.path}): ${v.licences.join(', ')}`);
    }
    console.error(
      'This project is Apache-2.0. Replace or remove each GPL/AGPL dependency before merging.',
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `Licence compliance check passed: ${checked} installed package(s) scanned` +
      (missing.length > 0
        ? ` (${missing.length} platform-specific package(s) not installed).`
        : '.'),
  );
}

main().catch((error) => {
  console.error('Licence compliance check could not run:', error);
  process.exitCode = 1;
});

'use strict';

const fs = require('node:fs');

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract the body of the changelog section for `version`.
 *
 * Recognised headings follow the committed CHANGELOG.md style:
 *   ## 0.2.0 — 2026-10-09
 *   ## 0.2.0 - 2026-10-09
 *   ## [0.2.0] - 2026-10-09
 * The section ends at the next level-2 heading (or end of file).
 */
function extractChangelogSection(changelog, version) {
  if (typeof changelog !== 'string' || typeof version !== 'string' || version === '') {
    throw new Error('changelog and version are required');
  }
  const heading = new RegExp(
    `^##\\s+\\[?${escapeRegExp(version)}\\]?(?:\\s*(?:—|-)\\s*.*)?\\s*$`,
    'm',
  );
  const match = heading.exec(changelog);
  if (!match) {
    throw new Error(`CHANGELOG.md has no section for version ${version}`);
  }
  const afterHeading = changelog.slice(match.index + match[0].length);
  const nextHeading = /^##\s+/m.exec(afterHeading);
  const body = (nextHeading ? afterHeading.slice(0, nextHeading.index) : afterHeading).trim();
  if (body === '') {
    throw new Error(`CHANGELOG.md section for version ${version} is empty`);
  }
  return body;
}

/**
 * Build release notes for a `v<version>` tag. The tag must match the version
 * in package.json exactly, and CHANGELOG.md must contain a non-empty section
 * for that version.
 */
function buildReleaseNotes({ tag, changelog, packageVersion }) {
  if (typeof tag !== 'string' || !tag.startsWith('v')) {
    throw new Error(`Release tag must start with "v" (got ${JSON.stringify(tag)})`);
  }
  if (typeof packageVersion !== 'string' || packageVersion === '') {
    throw new Error('package.json has no version');
  }
  const expectedTag = `v${packageVersion}`;
  if (tag !== expectedTag) {
    throw new Error(
      `Release tag ${tag} does not match package.json version ${packageVersion} (expected ${expectedTag})`,
    );
  }
  return extractChangelogSection(changelog, packageVersion);
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`missing value for ${flag}`);
    if (flag === '--tag') options.tag = value;
    else if (flag === '--changelog') options.changelog = value;
    else if (flag === '--package') options.package = value;
    else if (flag === '--out') options.out = value;
    else throw new Error(`unknown option ${flag}`);
  }
  for (const required of ['tag', 'changelog', 'package']) {
    if (!options[required]) throw new Error(`--${required} is required`);
  }
  return options;
}

function main(argv) {
  const options = parseArgs(argv);
  const changelog = fs.readFileSync(options.changelog, 'utf8');
  const pkg = JSON.parse(fs.readFileSync(options.package, 'utf8'));
  const notes = buildReleaseNotes({
    tag: options.tag,
    changelog,
    packageVersion: pkg.version,
  });
  if (options.out) fs.writeFileSync(options.out, `${notes}\n`);
  else process.stdout.write(`${notes}\n`);
}

if (require.main === module) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      `release-notes: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}

module.exports = {
  extractChangelogSection,
  buildReleaseNotes,
  parseArgs,
};

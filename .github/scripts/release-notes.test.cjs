'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { extractChangelogSection, buildReleaseNotes, parseArgs } = require('./release-notes.cjs');

const CHANGELOG = `# Changelog

## Unreleased

- Work in progress.

## 0.2.0 — 2026-10-09

### Fixed
- Follows the RPC cursor across pages.

### Added
- Route tests.

## 0.1.0 — 2026-09-02

Initial indexer and read API.
`;

test('extracts the matching version section and stops before the next heading', () => {
  const notes = extractChangelogSection(CHANGELOG, '0.2.0');
  assert.ok(notes.startsWith('### Fixed'));
  assert.ok(notes.includes('Follows the RPC cursor across pages.'));
  assert.ok(notes.endsWith('Route tests.'));
  assert.ok(!notes.includes('Initial indexer'));
  assert.ok(!notes.includes('Unreleased'));
});

test('extracts the last version section to the end of the file', () => {
  assert.equal(
    extractChangelogSection(CHANGELOG, '0.1.0'),
    'Initial indexer and read API.',
  );
});

test('supports bracket and hyphen heading variants', () => {
  const text = `# Changelog\n\n## [0.3.0] - 2026-11-01\n\n- Added a thing.\n`;
  assert.equal(extractChangelogSection(text, '0.3.0'), '- Added a thing.');
});

test('fails clearly when the version has no changelog section', () => {
  assert.throws(() => extractChangelogSection(CHANGELOG, '9.9.9'), /no section for version 9\.9\.9/);
});

test('fails when the section exists but is empty', () => {
  const text = `# Changelog\n\n## 0.4.0\n\n## 0.3.0\n\n- Old.\n`;
  assert.throws(() => extractChangelogSection(text, '0.4.0'), /section for version 0\.4\.0 is empty/);
});

test('release notes require the tag and package.json version to agree', () => {
  assert.equal(
    buildReleaseNotes({ tag: 'v0.2.0', changelog: CHANGELOG, packageVersion: '0.2.0' }),
    extractChangelogSection(CHANGELOG, '0.2.0'),
  );
  assert.throws(
    () => buildReleaseNotes({ tag: 'v0.2.1', changelog: CHANGELOG, packageVersion: '0.2.0' }),
    /v0\.2\.1 does not match package\.json version 0\.2\.0 \(expected v0\.2\.0\)/,
  );
});

test('release notes reject tags that do not start with v', () => {
  assert.throws(
    () => buildReleaseNotes({ tag: '0.2.0', changelog: CHANGELOG, packageVersion: '0.2.0' }),
    /must start with "v"/,
  );
});

test('parses the workflow CLI flags and rejects missing ones', () => {
  assert.deepEqual(
    parseArgs([
      '--tag',
      'v0.2.0',
      '--changelog',
      'CHANGELOG.md',
      '--package',
      'package.json',
      '--out',
      'notes.md',
    ]),
    {
      tag: 'v0.2.0',
      changelog: 'CHANGELOG.md',
      package: 'package.json',
      out: 'notes.md',
    },
  );
  assert.throws(() => parseArgs(['--tag', 'v0.2.0']), /--changelog is required/);
});

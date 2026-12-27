# Contributing to SCI Healthcare Backend

This service indexes Soroban contract events into a queryable read model and
serves them over a read-only HTTP API.

By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup
test2

Use Node 22 (`nvm use` reads `.nvmrc`). Its bundled npm 10 is what CI runs;
a lockfile written by npm 11 drops entries npm 10 requires and fails `npm ci`.

```bash
npm install
cp .env.example .env        # fill in contract ids from the contracts repo
npx prisma generate
npx prisma db push
npm run dev
```

You need contract ids from a deployment. Either run `scripts/deploy.sh` in
`sci-healthcare-contracts`, or use the testnet addresses in that repo's README.

```bash
npm run typecheck
npm test
```

### Lockfile changes

Every CI job and the Docker image install with `npm ci` under Node 22, so
`package-lock.json` has to be a file that npm 10 can read and that agrees with
`package.json`. Both halves are checked by the `Lockfile` workflow
(`.github/workflows/lockfile.yml`), which runs only when that file changes, in
seconds, and prints the commands below when it fails.

An npm installed by hand — or a newer npm left in `PATH` — writes a lockfile
npm 10 will not install, and the failure surfaces as resolution errors in
every other job. Fix it by throwing that lockfile away and regenerating it with
the version CI uses:

```bash
nvm use 22                      # .nvmrc pins Node 22; check with `npm --version`
git checkout package-lock.json
npm install                     # any dependency change you were making, with npm 10
git add package-lock.json && git commit
```

If `npm --version` does not print `10.x` after `nvm use 22`, the wrong npm is
first in `PATH` and the regeneration will produce the same bad file.

### Seeding local data

A fresh database is empty until the indexer catches up, which makes UI work
slow. `npm run db:seed` fills it with deterministic fake data — clinics in
each status, service catalogues, vouchers in every lifecycle status, and
receipts for the settled ones — so every list route has something to show:

```bash
npm run db:seed                      # 12 clinics, ~2 500 vouchers
SEED_VOUCHERS=100000 npm run db:seed # stress-sized seed for query-plan work
npm run db:seed -- --seed 7 --size small   # repeatable: one seed, identical rows
```

`--seed <n>` (default `0`) seeds the PRNG: two runs with the same seed write
identical rows, and a different seed writes a different but equally
repeatable dataset. `--size small|medium|large` picks 120, 2 500 or 25 000
vouchers (`SEED_VOUCHERS` still overrides the count).

The seed is defined in `prisma/seed.ts` (entry) and `src/scripts/seed.ts`
(data generation). Two guards keep it honest:

- It **refuses to run** unless `DATABASE_URL` is a SQLite file or a Postgres
  on `localhost`/`127.0.0.1`/`::1`. Fabricated rows are fine in a local
  projection; everywhere else the read model must mirror the chain.
- It only ever writes and deletes its own reserved id space (voucher ids
  from 9 000 000 000 000, addresses prefixed `GSEED`), so it cannot clobber
  indexed on-chain data. Re-running it resets those rows and ends on the
  same state, at any voucher count.

### Checking the read model against the chain

The database is a cache. `npm run indexer:reconcile` reads `get_voucher` for
every non-terminal voucher and reports any row that disagrees with the
contract; `-- --fix` rewrites those rows from chain state. Run it after
touching a handler or the decoder — a projection bug usually shows up there
before anyone notices it in the API.

### Optional: pre-commit lint hook

Run `npm install` once and the `prepare` script installs a git pre-commit hook
that runs ESLint on staged files. This catches lint errors locally before CI.
The hook is optional — contributors who prefer not to use it can skip it, but
CI still enforces the same rules.

### SQL parameterisation

Run `npm run lint:sql` before opening a pull request that touches a database
query. It fails if it finds `$queryRawUnsafe`, `$executeRawUnsafe`,
`Prisma.raw`, or SQL built by string concatenation or template interpolation.
Use Prisma's tagged templates instead (`$queryRaw\`...${value}...\``,
`$executeRaw\`...${value}...\`` or `Prisma.sql\`...${value}...\``): every
interpolated value becomes a bound parameter. CI runs the same check in the
`sql-lint` job.

## Non-negotiables

- **The database is a projection, never a source of truth.** Deleting it and
  replaying from the deploy ledger must reproduce it exactly. Do not add a
  column that cannot be derived from on-chain events.
- **This service is read-only and holds no keys.** It never signs or submits a
  transaction. Every write is signed in the user's wallet. Any PR that adds a
  signing key to this service will be rejected.
- **Never store patient-identifying data.** Only the opaque `beneficiaryRef`.
  Nothing may be written here that is not already public on chain.
- **i128 amounts are strings, never numbers.** `Number` silently loses precision
  above 2^53. Use `BigInt` for arithmetic and store decimal strings.
- **Event handlers must be idempotent.** The indexer replays on crash, so use
  upserts keyed by on-chain id, never an append or an increment. A crash
  between the writes and the cursor commit replays the whole page, so a
  handler that is not idempotent silently doubles data. `src/__tests__/idempotency.test.ts`
  replays a full lifecycle and compares every table; a new handler that
  breaks replay fails there.

## Testing

`npm test` runs against a throwaway SQLite file, so it needs no services.

CI runs the same suite against Postgres too — production is Postgres, and the
two engines disagree on ordering and string comparison in ways that only show
up with real data. To reproduce the Postgres job locally, point `DATABASE_URL`
at a database you are happy to lose (the setup drops and recreates the `public`
schema; it deliberately never uses `--force-reset` on a URL it did not create):

```bash
docker run --rm -e POSTGRES_USER=sci -e POSTGRES_PASSWORD=sci \
  -e POSTGRES_DB=sci_healthcare_test -p 5432:5432 postgres:16

./scripts/use-postgres.sh      # the provider is a literal in the schema
npx prisma generate
DATABASE_URL=postgresql://sci:sci@localhost:5432/sci_healthcare_test npm test
```

Do not commit the switched provider: `prisma/schema.prisma` stays `sqlite` on
`main`, and CI switches it in the Postgres job. The same script lands the
columns marked `// pg:decimal` (every i128 amount and price) as
`Decimal @db.Decimal(39, 0)`; on SQLite they stay strings, and `src/db.ts`
turns every Decimal read back into a decimal string.

## Decoding events

The trap this codebase has already hit once: fields marked `#[topic]` in the
Rust event struct are published in the event's **topic list**, not in its data
map. Reading them off the data map yields `undefined`, which then stringifies
into the database as the literal text `"undefined"` — a silent corruption, not a
crash.

`TOPIC_FIELDS` in `src/stellar/events.ts` restores names onto positional topic
values and **must** be kept in step with the contracts. If you add an event or
move a field between topic and data, update that map in the same change and add
a case to `src/__tests__/events.test.ts`.

The full pipeline — paging, the cursor and lease model, idempotency rules and
failure modes — is in [docs/architecture.md](docs/architecture.md). Read it
before changing anything under `src/stellar/`.

## Forking, Codespaces and pushing

Only maintainers can push to this repository, and `main` takes changes through
pull requests only. If `git push` answers `403` or `Permission denied`, the
push is going to `Godgift-care/sci-healthcare-backend` instead of your fork.

1. Fork the repository, then clone **your fork**
   (`gh repo fork Godgift-care/sci-healthcare-backend --clone` does both).
2. Create a branch, commit, and `git push -u origin <branch>`.
3. Open a pull request against `main`.

**GitHub Codespaces.** The repository has a [dev container](.devcontainer/), so
a codespace starts with the toolchain CI uses and the dependencies installed.
Create it from your fork (**Code → Codespaces** on your fork's page) and
`git push` works as usual. A codespace created from this repository without
write access cannot push here; GitHub offers to fork it for you on the first
push, or run `gh repo fork --remote` and push to the new `origin`.

A codespace cannot push changes to `.github/workflows/`: its token has no
workflow permission. Make those changes from a local clone.

Never commit a `.env` file, and never commit files you did not write. If
`git status` shows changes you do not recognise (an `init` file, edited
`package.json` scripts, a changed `.gitignore`, config files with one very long
line), stop and check your machine before pushing: see
[Security scan](#security-scan).

## Commits and PRs

Conventional commits, one logical change each:

```
feat(api): filter vouchers by expiry window
fix(indexer): advance the cursor only after a batch commits
test(events): cover an event with no data fields
```

- `npm run typecheck` and `npm test` must pass.
- New endpoints need a test and an entry in
  [docs/api-reference.md](docs/api-reference.md), plus the regenerated
  `openapi.json` and client (`npm run openapi:update && npm run build`).
  `src/__tests__/docs-links.test.ts` keeps the README and the docs pages linked.
- Endpoints that return user data must require a specific filter. An unfiltered
  dump invites scraping and will not be merged.

## How pull requests are merged

A bot merges pull requests automatically (squash) as soon as every CI check on the latest commit has passed, provided the pull request:

- is not a draft and has no `do-not-merge` label,
- links the issue you were assigned on Drips Wave, with a line such as `Closes #123` in the description (Wave points are awarded when that issue is closed as completed, which the bot does on merge),
- has no merge conflicts and is up to date with `main` (the bot comments if it is behind),
- passes the security scan (the `security-scan` status, see below),
- and, if it changes anything under `.github/` (CI workflows and repository automation), has been approved by a maintainer. The bot comments with the files that need approval.

So open your pull request as a draft until it is ready, and keep CI green. To stop an automatic merge, add the `do-not-merge` label or convert the pull request back to a draft.

### Security scan

Every pull request is scanned for malicious changes before it can be merged. The scan runs from `main`, reads your changes as data and never runs them. It reports on the pull request as the `security-scan` status and, if anything needs attention, in a comment listing each finding.

- **block** findings are never merged automatically. Examples are executables and unexpected binaries, hidden or bidirectional Unicode characters (Trojan Source), crypto miners, reverse shells, piping a download into a shell, reading credential files, dependencies from git URLs, tarballs or paths outside the repository, look-alike (typosquatted) package names, packages that do not exist on npm, lockfile entries from another registry or without an integrity hash, crates from outside crates.io, and packages listed as malware in the OSV database.
- **review** findings are common in legitimate work but also how malware gets in. Examples are new dependencies that are recent or rarely used, changed npm scripts, `eval` and spawned processes, encoded or minified code, new network hosts or Stellar addresses, shell scripts, and security-sensitive files. A maintainer reads the change and adds the `security-reviewed` label, after which it merges as usual. A new push removes the label, so the latest commit is always the one reviewed.

If a finding is a false positive, say so on the pull request; please do not try to reword code to get past the scan.

## Wave program

Issues carry `trivial` (100), `medium` (150) or `high` (200) complexity labels.
Read the [Wave rules](https://docs.drips.network/wave/terms-and-rules/); untested
or unreviewed LLM output is explicitly disallowed.

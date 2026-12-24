import { formatSqlViolation, scanSqlParameterisation } from './sql-parameterisation.js';

function main(): void {
  const targets = process.argv.slice(2);
  const result = scanSqlParameterisation(targets.length > 0 ? targets : ['.']);

  if (result.violations.length > 0) {
    for (const violation of result.violations) {
      console.error(formatSqlViolation(violation));
    }
    console.error(
      `SQL parameterisation check failed: ${result.violations.length} violation(s) in ${result.filesScanned} file(s).`,
    );
    process.exitCode = 1;
    return;
  }

  console.log(`SQL parameterisation check passed: ${result.filesScanned} file(s) scanned.`);
}

main();

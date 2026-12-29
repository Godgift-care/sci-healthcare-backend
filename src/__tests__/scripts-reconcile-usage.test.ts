import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * Kept in its own file because the validator throws while the module is being
 * evaluated, before `main()` exists to catch anything.
 */
const originalArgv = process.argv;

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe('reconcile command arguments', () => {
  it('rejects a bad sample count', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // Stop here as the real exit would. A mock that returns lets `main()` run on
    // in the background and exit after the test has restored `process.exit`.
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    vi.resetModules();
    process.argv = ['node', 'src/scripts/reconcile.ts', '--sample=-1'];

    await expect(import('../scripts/reconcile.js')).rejects.toThrow('exit 1');

    expect(error).toHaveBeenCalledWith('--sample <n> must be a non-negative integer');
    expect(exit).toHaveBeenCalledWith(1);
    // A cold import of the script's module graph can take several seconds.
  }, 30_000);
});

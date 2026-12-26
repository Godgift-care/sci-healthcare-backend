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
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.resetModules();
    process.argv = ['node', 'src/scripts/reconcile.ts', '--sample=-1'];

    await import('../scripts/reconcile.js');

    expect(error).toHaveBeenCalledWith('--sample <n> must be a non-negative integer');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

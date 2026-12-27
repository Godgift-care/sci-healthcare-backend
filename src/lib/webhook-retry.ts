/**
 * Per-subscription webhook retry policy (#443).
 *
 * Kept in its own module so `env.ts` can parse and validate the policy
 * without importing `webhooks.ts` (which imports `env.ts`). The dispatcher
 * evaluates the same policy with `retryDelayMs`.
 */

export type WebhookBackoffStrategy = 'exponential' | 'linear' | 'fixed';

export type WebhookRetryPolicy = {
  /** Total attempts before a delivery is abandoned. */
  maxAttempts: number;
  strategy: WebhookBackoffStrategy;
  /** First retry delay in milliseconds. */
  baseMs: number;
  /** Ceiling on any retry delay in milliseconds. */
  maxMs: number;
};

/** Give up after this many failed attempts by default. */
export const DEFAULT_WEBHOOK_MAX_ATTEMPTS = 6;
/** First retry delay by default; doubles per attempt. */
export const DEFAULT_WEBHOOK_BASE_BACKOFF_MS = 5_000;
/** Ceiling on the default retry delay. */
export const DEFAULT_WEBHOOK_MAX_BACKOFF_MS = 10 * 60_000;
export const DEFAULT_WEBHOOK_BACKOFF_STRATEGY: WebhookBackoffStrategy = 'exponential';

export const DEFAULT_WEBHOOK_RETRY: WebhookRetryPolicy = {
  maxAttempts: DEFAULT_WEBHOOK_MAX_ATTEMPTS,
  strategy: DEFAULT_WEBHOOK_BACKOFF_STRATEGY,
  baseMs: DEFAULT_WEBHOOK_BASE_BACKOFF_MS,
  maxMs: DEFAULT_WEBHOOK_MAX_BACKOFF_MS,
};

/**
 * Delay before the next attempt, in milliseconds.
 *
 * - `exponential` (default): base * 2^(attempt-1), capped at maxMs.
 * - `linear`: base * attempt, capped at maxMs.
 * - `fixed`: base, capped at maxMs.
 *
 * Attempt is 1-based: the delay after the first failed attempt is `baseMs`
 * for every strategy.
 */
export function retryDelayMs(
  attempt: number,
  policy: Pick<WebhookRetryPolicy, 'strategy' | 'baseMs' | 'maxMs'>,
): number {
  const base = Math.max(0, policy.baseMs);
  const max = Math.max(0, policy.maxMs);
  const n = Math.max(1, Math.trunc(attempt));
  switch (policy.strategy) {
    case 'fixed':
      return Math.min(base, max);
    case 'linear':
      return Math.min(base * n, max);
    case 'exponential':
      return Math.min(base * 2 ** (n - 1), max);
  }
}

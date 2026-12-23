import pino from 'pino';

import { env } from '../env.js';
import { logRedactionOptions, parseRedactFields } from './log-redaction.js';

/**
 * Shared pino options for every process logger, including the configured
 * redaction field list (#448). Kept in one place so a script logger cannot
 * silently omit what the API logger redacts.
 */
export function loggerOptions(extra: Record<string, unknown> = {}): pino.LoggerOptions {
  return {
    level: env.LOG_LEVEL,
    ...logRedactionOptions(parseRedactFields(env.LOG_REDACT_FIELDS)),
    ...extra,
  };
}

export function createLogger(extra: Record<string, unknown> = {}): pino.Logger {
  return pino(loggerOptions(extra));
}

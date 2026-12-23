import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { prisma } from '../db.js';
import { errorMessage, negotiateLanguage } from './i18n.js';

/**
 * Feature flags for gradual API rollouts (#479).
 *
 * A flag is one row in `FeatureFlag`. The middleware builds a per-request
 * context decorated on `request.featureFlags`; routes either ask it directly
 * (`request.featureFlags?.isEnabled(key)`) or declare `config.featureFlag` to
 * be gated before the handler runs.
 *
 * Bucketing is deterministic: the same flag key and subject always land in
 * the same 0-99 bucket, so raising the rollout percentage only adds subjects
 * and never moves someone out of the rollout.
 */

export type FeatureFlagLike = {
  key: string;
  enabled: boolean;
  rolloutPercentage: number;
};

export type FeatureFlagContext = {
  /** The stable identifier this request is bucketed by. */
  readonly subject: string;
  /** Whether the flag is enabled for this request. Missing rows and errors are false. */
  isEnabled(key: string): Promise<boolean>;
};

const UNKNOWN_SUBJECT = 'unknown';

/**
 * Stable 0-99 bucket for a flag/subject pair.
 *
 * FNV-1a over the combined string makes different flag keys independent, so
 * enabling a second flag does not roll out to the same slice of traffic by
 * accident. This is bucketing, not security, so a fast non-cryptographic hash
 * is enough.
 */
export function rolloutBucket(flagKey: string, subject: string): number {
  let hash = 0x811c9dc5;
  for (const char of `${flagKey}:${subject}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % 100;
}

/** Clamp a stored percentage to the valid 0-100 range. */
function clampPercentage(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.floor(value)));
}

/** Whether one flag row is on for one subject. */
export function isFeatureEnabledForSubject(flag: FeatureFlagLike, subject: string): boolean {
  if (!flag.enabled) return false;
  const percentage = clampPercentage(flag.rolloutPercentage);
  if (percentage === 0) return false;
  if (percentage === 100) return true;
  return rolloutBucket(flag.key, subject) < percentage;
}

/**
 * The subject a request is rolled out by: an identified API key if the
 * request carried one, otherwise its client IP (which honours trustProxy).
 * Unknown/private values never appear in the bucket input directly; the API
 * key id is already a hash of the credential.
 */
export function rolloutSubject(request: {
  apiKeyId?: string | null;
  ip?: string | undefined;
}): string {
  if (request.apiKeyId) return `api_key:${request.apiKeyId}`;
  return `ip:${request.ip ?? UNKNOWN_SUBJECT}`;
}

export async function loadFeatureFlags(): Promise<FeatureFlagLike[]> {
  return prisma.featureFlag.findMany({
    select: { key: true, enabled: true, rolloutPercentage: true },
  });
}

/**
 * Builds a request-scoped context. The database is read at most once, on the
 * first `isEnabled` call; a failed read is treated as every flag being off.
 */
export function createFeatureFlagContext(
  subject: string,
  load: () => Promise<FeatureFlagLike[]> = loadFeatureFlags,
): FeatureFlagContext {
  let flags: Promise<Map<string, FeatureFlagLike>> | null = null;

  const loadOnce = (): Promise<Map<string, FeatureFlagLike>> => {
    flags ??= load()
      .then((rows) => new Map(rows.map((flag) => [flag.key, flag])))
      .catch(() => new Map<string, FeatureFlagLike>());
    return flags;
  };

  return {
    subject,
    async isEnabled(key: string): Promise<boolean> {
      const flag = (await loadOnce()).get(key);
      return flag !== undefined && isFeatureEnabledForSubject(flag, subject);
    },
  };
}

/**
 * onRequest middleware: decorates every request with its lazy feature-flag
 * context. It runs after the API-key hook so the subject can use the key id,
 * and it makes no database query by itself.
 */
export function attachFeatureFlagContext(req: FastifyRequest): void {
  req.featureFlags = createFeatureFlagContext(rolloutSubject(req), async () => {
    try {
      return await loadFeatureFlags();
    } catch (err) {
      req.log.warn({ err }, 'feature flag lookup failed; treating all flags as disabled');
      return [];
    }
  });
}

/**
 * preValidation middleware: enforces `config.featureFlag` on routes that
 * declare one. Running before validation hides the route from callers outside
 * the rollout, while still running after the rate limiter's onRequest hook.
 *
 * A gated route for a subject outside the rollout answers exactly like an
 * unknown route (404 `route_not_found`), so a disabled feature is not
 * discoverable. Routes without a configured flag make no database query.
 */
export async function enforceFeatureFlag(req: FastifyRequest, reply: FastifyReply): Promise<void> {
  const gate = req.routeOptions.config?.featureFlag;
  if (typeof gate !== 'string' || gate.length === 0) return;
  const context = req.featureFlags;
  if (context && (await context.isEnabled(gate))) return;

  const language = negotiateLanguage(req.headers['accept-language']);
  await reply.code(404).send({
    error: 'route_not_found',
    message: errorMessage('route_not_found', language, `Route ${req.method} ${req.url} not found`, {
      method: req.method,
      url: req.url,
    }),
  });
}

export function registerFeatureFlagMiddleware(app: FastifyInstance): void {
  app.decorateRequest('featureFlags', null);
  app.addHook('onRequest', (req, _reply, done) => {
    attachFeatureFlagContext(req);
    done();
  });
  app.addHook('preValidation', enforceFeatureFlag);
}

declare module 'fastify' {
  interface FastifyRequest {
    featureFlags: FeatureFlagContext | null;
  }

  interface FastifyContextConfig {
    /** Roll this route out behind the named feature flag. */
    featureFlag?: string;
  }
}

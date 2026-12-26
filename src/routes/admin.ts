import { PassThrough } from 'node:stream';

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { setIndexerPaused as setIndexerPausedInRepository } from '../repositories/operations.js';
import {
  ADMIN_SIGNATURE_HEADER,
  ADMIN_TIMESTAMP_HEADER,
  verifyAdminRequestSignature,
} from '../lib/admin-signature.js';
import { ApiError } from '../lib/errors.js';
import { recordIndexerPaused } from '../lib/metrics.js';

/** The optional JSON body accepted by the indexer control actions. */
const adminActionBody = z
  .object({
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

const adminActionResponse = z.object({
  paused: z.boolean(),
  lastLedger: z.number().int(),
});

export type AdminRoutesOptions = {
  /** Configured signing secrets, newest first; empty disables the admin API. */
  secrets: readonly string[];
};

type RawAdminRequest = FastifyRequest & { adminRawBody?: string };

/**
 * Returns the exact raw body text that was signed.
 *
 * Requests without a body have an empty raw body, which is a valid HMAC input;
 * any configured content type other than JSON will not have set `adminRawBody`
 * and therefore cannot verify unless the body was empty.
 */
function rawBodyOf(req: FastifyRequest): string {
  return (req as RawAdminRequest).adminRawBody ?? '';
}

/** Parses the optional action body after the signature has been verified. */
function parseActionBody(req: FastifyRequest): z.infer<typeof adminActionBody> {
  const raw = rawBodyOf(req).trim();
  if (raw === '') return {};
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    throw new ApiError(400, 'bad_request', 'Request body must be valid JSON');
  }
  const parsed = adminActionBody.safeParse(parsedJson);
  if (!parsed.success) {
    throw new ApiError(400, 'bad_request', 'Invalid request body', parsed.error.issues);
  }
  return parsed.data;
}

async function setIndexerPaused(
  req: FastifyRequest,
  paused: boolean,
): Promise<z.infer<typeof adminActionResponse>> {
  const action = parseActionBody(req);
  const state = await setIndexerPausedInRepository(paused);
  if (!state) {
    throw new ApiError(
      409,
      'indexer_not_initialized',
      'IndexerState does not exist; start the indexer once before changing its pause state',
    );
  }
  recordIndexerPaused(paused);
  req.log.info(
    { adminAction: paused ? 'indexer_pause' : 'indexer_resume', reason: action.reason },
    'admin indexer control',
  );
  return state;
}

/**
 * Signed admin operations (#475).
 *
 * This is a POST-only surface for operator actions that already exist as CLI
 * scripts (`indexer:pause` / `indexer:resume`). Every route in this plugin
 * requires an HMAC-SHA256 signature over the raw request body plus a timestamp
 * header (see `src/lib/admin-signature.ts`). With no signing secret configured
 * the whole surface answers `503 admin_disabled` rather than accepting
 * unsigned calls.
 */
export function adminRoutes(app: FastifyInstance, opts: AdminRoutesOptions): void {
  // Keep the exact bytes for HMAC verification instead of re-serialising the
  // parsed object. The app-level JSON parser already owns
  // `application/json`, so the raw stream is mirrored here before it is parsed.
  app.addHook('preParsing', (req, _reply, payload, done) => {
    const chunks: Buffer[] = [];
    const mirror = new PassThrough();
    mirror.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    mirror.on('end', () => {
      (req as RawAdminRequest).adminRawBody = Buffer.concat(chunks).toString('utf8');
    });
    payload.pipe(mirror);
    done(null, mirror);
  });

  app.addHook('preHandler', (req, _reply, done) => {
    try {
      if (opts.secrets.length === 0) {
        throw new ApiError(
          503,
          'admin_disabled',
          'Admin API is disabled because ADMIN_SIGNING_SECRET is not configured',
        );
      }
      const check = verifyAdminRequestSignature({
        body: rawBodyOf(req),
        signature: req.headers[ADMIN_SIGNATURE_HEADER],
        timestamp: req.headers[ADMIN_TIMESTAMP_HEADER],
        secrets: opts.secrets,
      });
      if (!check.ok) {
        throw new ApiError(401, check.code, check.message);
      }
    } catch (err) {
      done(err as Error);
      return;
    }
    done();
  });

  const schema = {
    tags: ['admin'],
    summary: 'Pause the indexer',
    description:
      'Pauses the durable indexer cursor without a redeploy. Requires ' +
      '`X-Admin-Timestamp` and `X-Admin-Signature` headers; the signature is the ' +
      'hex HMAC-SHA256 of `<timestamp>.<raw request body>`. The optional JSON ' +
      'body may carry a short `reason` (1-500 characters) for the audit log.',
    response: { 200: adminActionResponse },
  };

  app.post('/admin/indexer/pause', { schema }, (req) => setIndexerPaused(req, true));

  app.post(
    '/admin/indexer/resume',
    {
      schema: {
        ...schema,
        summary: 'Resume the indexer',
        description:
          'Resumes a paused indexer from its saved cursor. Requires the same signed ' +
          'headers as `POST /admin/indexer/pause`.',
      },
    },
    (req) => setIndexerPaused(req, false),
  );
}

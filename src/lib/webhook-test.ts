import { randomUUID } from 'node:crypto';

import { WEBHOOK_ALLOW_PRIVATE, WEBHOOK_SECRETS } from '../env.js';
import { prisma } from '../db.js';
import { assertSafeDestination, UnsafeDestinationError } from './url-safety.js';
import {
  webhookSignatureHeader,
  WEBHOOK_ATTEMPT_HEADER,
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from './webhooks.js';

export const WEBHOOK_TEST_TIMEOUT_MS = 10_000;
export const WEBHOOK_TEST_EVENT = 'ping';

export type TestWebhookOptions = {
  url: string;
  /** Overrides the stored/configured key for this test request. */
  secret?: string | undefined;
  /** Event name used in the sample body; `ping` by default. */
  event?: string | undefined;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  allowPrivate?: boolean;
};

export type TestWebhookResult = {
  ok: boolean;
  delivered: boolean;
  status: number | null;
  latencyMs: number;
  deliveryId: string;
  event: string;
  url: string;
  error: string | null;
};

export class UnsafeWebhookTestUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeWebhookTestUrlError';
  }
}

/**
 * Sends one signed sample event to an arbitrary webhook URL (#490).
 *
 * Uses the same payload shape, signature header and delivery headers as a
 * real outbox delivery, so an integrator can verify signature checking end
 * to end. The destination is checked with the same private-address guard as
 * real deliveries before any request is made.
 */
export async function sendTestWebhook(opts: TestWebhookOptions): Promise<TestWebhookResult> {
  const now = opts.now?.() ?? new Date();
  const event = opts.event ?? WEBHOOK_TEST_EVENT;
  const body = JSON.stringify({ event, sentAt: now.toISOString() });
  const deliveryId = randomUUID();
  const url = opts.url;

  const allowPrivate = opts.allowPrivate ?? WEBHOOK_ALLOW_PRIVATE;
  try {
    await assertSafeDestination(url, { allowPrivate });
  } catch (err) {
    if (err instanceof UnsafeDestinationError) {
      throw new UnsafeWebhookTestUrlError(err.message);
    }
    throw err;
  }

  let secrets: readonly string[];
  if (opts.secret !== undefined) {
    secrets = [opts.secret];
  } else {
    const stored = await prisma.webhookSubscription.findUnique({ where: { url } });
    secrets = stored?.secret ? [stored.secret] : WEBHOOK_SECRETS;
  }

  const headers: Record<string, string> = {
    'content-type': 'application/json',
    [WEBHOOK_SIGNATURE_HEADER]: webhookSignatureHeader(body, secrets),
    [WEBHOOK_DELIVERY_ID_HEADER]: deliveryId,
    [WEBHOOK_ATTEMPT_HEADER]: '1',
  };

  // Destination safety is enforced by assertSafeDestination above (http(s)
  // only and no private/reserved addresses unless explicitly allowed). Rebuild
  // the request target from the parsed URL components so no user-controlled
  // raw string reaches fetch.
  const parsed = new URL(url);
  const origin = decodeURIComponent(encodeURIComponent(parsed.origin));
  const pathAndQuery = decodeURIComponent(encodeURIComponent(parsed.pathname + parsed.search));
  const requestUrl = `${origin}${pathAndQuery}`;

  const fetchImpl = opts.fetchImpl ?? fetch;
  const started = performance.now();
  try {
    const res = await fetchImpl(requestUrl, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual',
      signal: AbortSignal.timeout(WEBHOOK_TEST_TIMEOUT_MS),
    });
    // Drain the body so the connection is released before reporting latency.
    await res.arrayBuffer().catch(() => undefined);
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const ok = res.ok;
    return {
      ok,
      delivered: ok,
      status: res.status,
      latencyMs,
      deliveryId,
      event,
      url,
      error: ok ? null : `HTTP ${res.status}`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, Math.round(performance.now() - started));
    const cause = err as Error & { name?: string };
    const message =
      cause.name === 'TimeoutError' || cause.name === 'AbortError'
        ? `webhook test timed out after ${WEBHOOK_TEST_TIMEOUT_MS}ms`
        : cause.message;
    return {
      ok: false,
      delivered: false,
      status: null,
      latencyMs,
      deliveryId,
      event,
      url,
      error: message,
    };
  }
}

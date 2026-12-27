import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { WebSocket } from 'ws';

import { env } from '../env.js';
import {
  acquireStreamSlot,
  lifecycleEventForStatus,
  LIFECYCLE_EVENTS,
  releaseStreamSlot,
  statusForLifecycleToken,
  subscribeVoucherSignals,
  type VoucherSignal,
} from '../lib/event-bus.js';
import { ApiError } from '../lib/errors.js';
import { accountAddress } from '../lib/stellar-address.js';

/**
 * Real-time voucher subscriptions over WebSocket (#429).
 *
 * `GET /stream` (SSE) already forwards the same committed signals to a
 * voucher or clinic watcher. This route is the bidirectional counterpart:
 * one socket, many subscriptions, changed at runtime.
 *
 * Protocol — every frame is one JSON object:
 *
 * - On connect the server sends `{type:'welcome', events, subscriptions}`.
 *   `events` names every lifecycle a subscription may filter on.
 * - `{"type":"subscribe","voucherId":"5001"}` or
 *   `{"type":"subscribe","providerAddress":"G…"}` subscribes this socket.
 *   `voucher`/`provider` are accepted as aliases, as the SSE query uses.
 *   An optional `events` array narrows it to lifecycle words (`funded`,
 *   `claimed`, `settled`, `disputed`, …) or raw contract names
 *   (`voucher_settled`); omitted means every lifecycle event. The server
 *   answers `{type:'subscribed', subscription}`.
 * - `{"type":"unsubscribe", …}` removes the matching subscription and
 *   answers `{type:'unsubscribed', subscription}`.
 * - `{"type":"ping"}` answers `{type:'pong'}`; the server also sends a
 *   `ping` frame every `SSE_HEARTBEAT_MS` so a proxy cannot idle-kill a
 *   quiet socket unnoticed.
 * - A lifecycle transition matching a subscription arrives as
 *   `{type:'voucher_settled', event:'settled', id, voucherId,
 *   providerAddress, status, ledger, txHash, at}` — the same facts (and the
 *   same omissions) as an SSE frame: never a beneficiary reference.
 * - Anything malformed answers `{type:'error', error:'invalid_message'}`
 *   and the socket stays open; only a client that has stopped reading is
 *   closed, because its queued frames would grow without bound.
 *
 * The connect URL may carry the first subscription as a query string, like
 * the SSE route: `?voucher=5001`, `?provider=G…`, and optionally
 * `?events=settled,disputed`. Both filters at once is a handshake-time 400.
 * With neither, the socket simply opens with no subscriptions and waits for
 * `subscribe` messages — unlike the SSE firehose this route refuses to
 * offer, a subscription here is always explicit, so nothing is watched
 * until a client says what it wants.
 *
 * This is live-only by design: the bus keeps no history, so a signal that
 * lands while a client is reconnecting is missed here and recovered from
 * the JSON routes (or the SSE route's `Last-Event-ID` replay), exactly as
 * the split-deployment caveat in `lib/event-bus.ts` describes. Frames are
 * published only after the indexer commits, so a client is never told about
 * a state the API cannot yet serve.
 */

/** Subscriptions one socket may hold; past this the client must consolidate. */
const MAX_SUBSCRIPTIONS_PER_SOCKET = 20;

/** A socket whose unsent bytes pass this is not reading; drop it (#308). */
const MAX_BUFFERED_BYTES = 1_000_000;

type Subscription = {
  kind: 'voucher' | 'provider';
  value: string;
  /** Statuses to forward, or null for every lifecycle event. */
  statuses: ReadonlySet<string> | null;
};

const subscribeQuery = z
  .object({
    voucher: z.string().min(1).max(64).optional(),
    provider: accountAddress.optional(),
    events: z.string().max(512).optional(),
  })
  .refine(
    (data) => Boolean(data.voucher) !== Boolean(data.provider) || (!data.voucher && !data.provider),
    {
      message: 'Provide at most one of: voucher, provider',
      path: ['voucher', 'provider'],
    },
  );

const subscribeMessage = z.object({
  type: z.enum(['subscribe', 'unsubscribe']),
  voucher: z.string().min(1).max(64).optional(),
  voucherId: z.string().min(1).max(64).optional(),
  provider: accountAddress.optional(),
  providerAddress: accountAddress.optional(),
  events: z.union([z.string().max(512), z.array(z.string().min(1).max(64)).max(16)]).optional(),
});

/** Parses an `events` filter (array or comma string) into statuses. */
function parseEventFilter(
  events: string | readonly string[] | undefined,
): { statuses: ReadonlySet<string> | null } | { error: string } {
  if (events === undefined) return { statuses: null };
  const tokens = (typeof events === 'string' ? events.split(',') : [...events])
    .map((token) => token.trim())
    .filter((token) => token !== '');
  if (tokens.length === 0) return { statuses: null };
  const statuses = new Set<string>();
  for (const token of tokens) {
    const status = statusForLifecycleToken(token);
    if (!status) {
      return {
        error: `Unknown lifecycle event "${token}"; use one of: ${LIFECYCLE_EVENTS.join(', ')} (or a voucher_* contract event name)`,
      };
    }
    statuses.add(status);
  }
  return { statuses };
}

/** The wire shape of one subscription, in an acknowledgement frame. */
function describeSubscription(sub: Subscription): Record<string, unknown> {
  return {
    ...(sub.kind === 'voucher' ? { voucherId: sub.value } : { providerAddress: sub.value }),
    events:
      sub.statuses === null
        ? [...LIFECYCLE_EVENTS]
        : [...sub.statuses].map((status) => lifecycleEventForStatus(status)),
  };
}

/** One signal as a WebSocket frame: the SSE facts plus the lifecycle word. */
function signalFrame(signal: VoucherSignal): Record<string, unknown> {
  return {
    type: signal.type,
    event: lifecycleEventForStatus(signal.status),
    id: signal.id,
    voucherId: signal.voucherId,
    providerAddress: signal.providerAddress,
    status: signal.status,
    ledger: signal.ledger,
    txHash: signal.txHash,
    at: signal.at,
  };
}

export function websocketRoutes(app: FastifyInstance): void {
  /** Sockets this scope is holding, so closing the app releases them. */
  const open = new Set<WebSocket>();

  // As with the SSE stream, a socket the app is closing must not keep
  // `server.close()` waiting: end every held socket before Fastify closes.
  app.addHook('preClose', () => {
    for (const socket of open) {
      try {
        socket.close(1001, 'server shutting down');
      } catch {
        // Already gone; its own close handler releases the slot.
      }
    }
    open.clear();
  });

  app.get(
    '/ws',
    {
      websocket: true,
      schema: {
        tags: ['stream'],
        summary: 'Live voucher subscriptions (WebSocket)',
        description:
          'Upgrades to a WebSocket. Send {"type":"subscribe","voucherId":"…"} or ' +
          '{"type":"subscribe","providerAddress":"G…"} (optionally with an `events` ' +
          'filter such as ["settled","disputed"]) and receive one JSON frame per ' +
          'committed lifecycle transition: funded, claimed, attested, settled, ' +
          'disputed or refunded. Frames carry id, voucherId, providerAddress, ' +
          'status, ledger, txHash and at, and never a beneficiary reference. ' +
          'The optional ?voucher= / ?provider= / ?events= query subscribes at ' +
          'connect time. Live only: refetch the JSON routes for anything ' +
          'committed while disconnected.',
      },
      // Runs before the upgrade (see @fastify/websocket): a bad query is an
      // ordinary HTTP 400 here, not a frame on a socket that never opened.
      preValidation: (req, _reply, done) => {
        const parsed = subscribeQuery.safeParse(req.query);
        if (!parsed.success) {
          done(new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues));
          return;
        }
        const events = parseEventFilter(parsed.data.events);
        if ('error' in events) {
          done(new ApiError(400, 'invalid_query', events.error));
          return;
        }
        done();
      },
    },
    (socket: WebSocket, req: FastifyRequest) => {
      if (!acquireStreamSlot(env.SSE_MAX_CONNECTIONS)) {
        send(socket, {
          type: 'error',
          error: 'stream_full',
          message: `This instance is holding its ${env.SSE_MAX_CONNECTIONS} open streams; try again shortly`,
        });
        socket.close(1013, 'stream_full');
        return;
      }
      open.add(socket);

      const subscriptions = new Map<string, Subscription>();
      let released = false;
      let heartbeat: NodeJS.Timeout | null = null;
      let unsubscribe: (() => void) | null = null;

      const cleanup = (): void => {
        if (released) return;
        released = true;
        if (heartbeat) clearInterval(heartbeat);
        if (unsubscribe) unsubscribe();
        open.delete(socket);
        releaseStreamSlot();
      };

      const subKey = (kind: Subscription['kind'], value: string): string => `${kind}:${value}`;

      const addSubscription = (sub: Subscription): void => {
        subscriptions.set(subKey(sub.kind, sub.value), sub);
      };

      const sendFrame = (frame: Record<string, unknown>): void => {
        // A client that has stopped draining is closed rather than allowed
        // to pin an unbounded buffer of chain state in this process; it
        // reconnects and refetches, as the SSE route does (#308).
        if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
          socket.close(1013, 'slow consumer');
          return;
        }
        send(socket, frame);
      };

      const handleSubscribe = (
        kind: Subscription['kind'],
        value: string,
        parsedEvents: ReturnType<typeof parseEventFilter>,
      ): void => {
        if ('error' in parsedEvents) {
          sendFrame({ type: 'error', error: 'invalid_message', message: parsedEvents.error });
          return;
        }
        const existing = subscriptions.get(subKey(kind, value));
        if (!existing && subscriptions.size >= MAX_SUBSCRIPTIONS_PER_SOCKET) {
          sendFrame({
            type: 'error',
            error: 'subscription_limit',
            message: `At most ${MAX_SUBSCRIPTIONS_PER_SOCKET} subscriptions per socket`,
          });
          return;
        }
        const sub: Subscription = { kind, value, statuses: parsedEvents.statuses };
        addSubscription(sub);
        sendFrame({ type: 'subscribed', subscription: describeSubscription(sub) });
      };

      // Attached synchronously, before anything async: a client may send its
      // first subscribe the moment the socket opens.
      socket.on('message', (data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(messageText(data));
        } catch {
          sendFrame({
            type: 'error',
            error: 'invalid_message',
            message: 'Message is not valid JSON',
          });
          return;
        }
        if (
          parsed &&
          typeof parsed === 'object' &&
          (parsed as { type?: unknown }).type === 'ping'
        ) {
          sendFrame({ type: 'pong' });
          return;
        }
        const message = subscribeMessage.safeParse(parsed);
        if (!message.success) {
          sendFrame({
            type: 'error',
            error: 'invalid_message',
            message:
              'Send {"type":"subscribe","voucherId":"…"} or {"type":"subscribe","providerAddress":"G…"}',
            details: message.error.issues,
          });
          return;
        }
        const { type, voucher, voucherId, provider, providerAddress, events } = message.data;
        const voucherValue = voucherId ?? voucher;
        const providerValue = providerAddress ?? provider;
        if (Boolean(voucherValue) === Boolean(providerValue)) {
          sendFrame({
            type: 'error',
            error: 'invalid_message',
            message: 'Provide exactly one of: voucherId, providerAddress',
          });
          return;
        }
        if (type === 'unsubscribe') {
          const kind = voucherValue ? 'voucher' : 'provider';
          const value = (voucherValue ?? providerValue)!;
          const removed = subscriptions.delete(subKey(kind, value));
          sendFrame({
            type: 'unsubscribed',
            subscription: describeSubscription({
              kind,
              value,
              statuses: null,
            }),
            removed,
          });
          return;
        }
        handleSubscribe(
          voucherValue ? 'voucher' : 'provider',
          (voucherValue ?? providerValue)!,
          parseEventFilter(events),
        );
      });

      socket.on('close', cleanup);
      socket.on('error', cleanup);

      unsubscribe = subscribeVoucherSignals((signal) => {
        if (socket.readyState !== socket.OPEN) return;
        for (const sub of subscriptions.values()) {
          const wanted =
            sub.kind === 'voucher'
              ? signal.voucherId === sub.value
              : signal.providerAddress === sub.value;
          if (!wanted) continue;
          if (sub.statuses !== null && !sub.statuses.has(signal.status)) continue;
          sendFrame(signalFrame(signal));
          break;
        }
      });

      heartbeat = setInterval(() => sendFrame({ type: 'ping' }), env.SSE_HEARTBEAT_MS);
      heartbeat.unref();

      // A subscription asked for on the connect URL is answered with the
      // same acknowledgement a `subscribe` message gets, in the welcome.
      const query = subscribeQuery.safeParse(req.query);
      const initial: Subscription[] = [];
      if (query.success) {
        const { voucher, provider, events } = query.data;
        const parsedEvents = parseEventFilter(events);
        if ('statuses' in parsedEvents && (voucher || provider)) {
          const sub: Subscription = {
            kind: voucher ? 'voucher' : 'provider',
            value: (voucher ?? provider)!,
            statuses: parsedEvents.statuses,
          };
          addSubscription(sub);
          initial.push(sub);
        }
      }

      sendFrame({
        type: 'welcome',
        events: [...LIFECYCLE_EVENTS],
        subscriptions: initial.map(describeSubscription),
        at: new Date().toISOString(),
      });
    },
  );
}

function messageText(data: WebSocket.RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function send(socket: WebSocket, frame: Record<string, unknown>): void {
  try {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
  } catch {
    // A socket that died between the check and the write is cleaned up by
    // its own close handler.
  }
}

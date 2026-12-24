import type { AddressInfo } from 'node:net';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * #429 — WebSocket voucher subscriptions, driven through a real socket.
 *
 * Like `stream.test.ts`, `app.inject()` cannot be used: it waits for a
 * response to finish, and a subscription is defined by not finishing. The
 * Node 22 global `WebSocket` client is the driver. Environment is set
 * before the app import for the same reason the SSE suite does it:
 * `src/env.ts` reads it once at module load.
 */
process.env.SSE_MAX_CONNECTIONS = '8';
process.env.SSE_HEARTBEAT_MS = '250';

const { buildApp } = await import('../app.js');
const { prisma } = await import('../db.js');
const { publishVoucherSignals } = await import('../lib/event-bus.js');

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const OTHER_CLINIC = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const TX_HASH = 'c'.repeat(64);

let app: Awaited<ReturnType<typeof buildApp>>;
let port = 0;

type Frame = Record<string, unknown>;

const sockets: WebSocket[] = [];

function connect(path: string): Promise<{ socket: WebSocket; frames: Frame[]; raw: string[] }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    sockets.push(socket);
    const frames: Frame[] = [];
    const raw: string[] = [];
    socket.addEventListener('message', (event) => {
      const text = String(event.data);
      raw.push(text);
      frames.push(JSON.parse(text) as Frame);
    });
    socket.addEventListener('open', () => resolve({ socket, frames, raw }), { once: true });
    socket.addEventListener('error', () => reject(new Error('websocket error')), { once: true });
  });
}

function signal(overrides: Record<string, unknown> = {}): Frame {
  return {
    id: 'ws-ev-1',
    type: 'voucher_settled',
    voucherId: '9001',
    providerAddress: CLINIC,
    status: 'Settled',
    ledger: 101,
    txHash: TX_HASH,
    at: '2026-10-01T00:00:00.000Z',
    ...overrides,
  };
}

const ofType = (frames: Frame[], type: string): Frame[] => frames.filter((f) => f.type === type);

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.listen({ port: 0, host: '127.0.0.1' });
  port = (app.server.address() as AddressInfo).port;
}, 30_000);

afterEach(() => {
  while (sockets.length > 0) {
    const socket = sockets.pop()!;
    try {
      socket.close();
    } catch {
      // Already closed by the assertion that used it.
    }
  }
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('GET /ws (#429)', () => {
  it('welcomes, subscribes by voucher, and forwards the committed transition', async () => {
    const { socket, frames, raw } = await connect('/v1/ws');
    await vi.waitFor(() => expect(ofType(frames, 'welcome')).toHaveLength(1));
    expect(ofType(frames, 'welcome')[0]).toMatchObject({
      events: expect.arrayContaining(['funded', 'claimed', 'settled', 'disputed']),
      subscriptions: [],
    });

    socket.send(JSON.stringify({ type: 'subscribe', voucherId: '9001' }));
    await vi.waitFor(() => expect(ofType(frames, 'subscribed')).toHaveLength(1));
    expect(ofType(frames, 'subscribed')[0]!.subscription).toMatchObject({ voucherId: '9001' });

    publishVoucherSignals([signal() as never]);
    publishVoucherSignals([signal({ id: 'ws-ev-other', voucherId: '9999' }) as never]);

    await vi.waitFor(() => expect(ofType(frames, 'voucher_settled')).toHaveLength(1));
    expect(ofType(frames, 'voucher_settled')[0]).toMatchObject({
      type: 'voucher_settled',
      event: 'settled',
      id: 'ws-ev-1',
      voucherId: '9001',
      providerAddress: CLINIC,
      status: 'Settled',
      ledger: 101,
      txHash: TX_HASH,
    });
    // The one thing a live feed must never carry.
    expect(raw.join('\n')).not.toContain('beneficiary');
  });

  it('filters a clinic subscription by lifecycle event', async () => {
    const { socket, frames } = await connect('/v1/ws');
    await vi.waitFor(() => expect(ofType(frames, 'welcome')).toHaveLength(1));

    socket.send(
      JSON.stringify({ type: 'subscribe', providerAddress: CLINIC, events: ['settled'] }),
    );
    await vi.waitFor(() => expect(ofType(frames, 'subscribed')).toHaveLength(1));

    publishVoucherSignals([
      signal({ id: 'ws-claimed', type: 'voucher_claimed', status: 'Claimed' }) as never,
    ]);
    publishVoucherSignals([signal({ id: 'ws-settled' }) as never]);
    publishVoucherSignals([
      signal({ id: 'ws-other-clinic', providerAddress: OTHER_CLINIC }) as never,
    ]);

    await vi.waitFor(() => expect(ofType(frames, 'voucher_settled')).toHaveLength(1));
    expect(ofType(frames, 'voucher_claimed')).toHaveLength(0);
  });

  it('subscribes from the connect query and answers ping with pong', async () => {
    const { socket, frames } = await connect(`/v1/ws?voucher=9001&events=settled,disputed`);
    await vi.waitFor(() => expect(ofType(frames, 'welcome')).toHaveLength(1));
    expect(ofType(frames, 'welcome')[0]!.subscriptions).toEqual([
      { voucherId: '9001', events: ['settled', 'disputed'] },
    ]);

    socket.send(JSON.stringify({ type: 'ping' }));
    await vi.waitFor(() => expect(ofType(frames, 'pong')).toHaveLength(1));

    publishVoucherSignals([
      signal({ id: 'ws-disputed', type: 'voucher_disputed', status: 'Disputed' }) as never,
    ]);
    await vi.waitFor(() => expect(ofType(frames, 'voucher_disputed')).toHaveLength(1));
    expect(ofType(frames, 'voucher_disputed')[0]).toMatchObject({ event: 'disputed' });
  });

  it('stops forwarding after unsubscribe', async () => {
    const { socket, frames } = await connect('/v2/ws');
    socket.send(JSON.stringify({ type: 'subscribe', voucherId: '9001' }));
    await vi.waitFor(() => expect(ofType(frames, 'subscribed')).toHaveLength(1));
    socket.send(JSON.stringify({ type: 'unsubscribe', voucherId: '9001' }));
    await vi.waitFor(() => expect(ofType(frames, 'unsubscribed')).toHaveLength(1));

    publishVoucherSignals([signal({ id: 'ws-after-unsub' }) as never]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(ofType(frames, 'voucher_settled')).toHaveLength(0);
  });

  it('answers malformed messages with an error frame and keeps the socket open', async () => {
    const { socket, frames } = await connect('/v1/ws');
    await vi.waitFor(() => expect(ofType(frames, 'welcome')).toHaveLength(1));

    socket.send('not json');
    socket.send(JSON.stringify({ type: 'subscribe', voucherId: '1', providerAddress: CLINIC }));
    socket.send(JSON.stringify({ type: 'subscribe', voucherId: '1', events: ['exploded'] }));
    await vi.waitFor(() => expect(ofType(frames, 'error')).toHaveLength(3));
    expect(ofType(frames, 'error')[0]).toMatchObject({ error: 'invalid_message' });
    expect(socket.readyState).toBe(WebSocket.OPEN);

    // Still subscribed-able afterwards.
    socket.send(JSON.stringify({ type: 'subscribe', voucherId: '9001' }));
    await vi.waitFor(() => expect(ofType(frames, 'subscribed')).toHaveLength(1));
  });

  it('refuses a handshake that names both a voucher and a provider', async () => {
    await expect(connect(`/v1/ws?voucher=9001&provider=${CLINIC}`)).rejects.toThrow();
  });

  it('serves the legacy alias and /v2 alike', async () => {
    for (const path of ['/ws?voucher=9001', '/v2/ws?voucher=9001']) {
      const { frames } = await connect(path);
      await vi.waitFor(() => expect(ofType(frames, 'welcome')).toHaveLength(1));
      expect(ofType(frames, 'welcome')[0]!.subscriptions).toEqual([
        expect.objectContaining({ voucherId: '9001' }),
      ]);
    }
  });
});

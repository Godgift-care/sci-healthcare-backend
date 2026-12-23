import { Worker } from 'node:worker_threads';

import { decodeEvent, TOPIC_FIELDS, type DecodedEvent } from './events.js';
import { serializeRaw } from './failed.js';

/**
 * Parallel event decoding with a configurable worker count (#438).
 *
 * The indexer spends a measurable share of a busy cycle converting Soroban
 * XDR topics and values into native JavaScript values. That work is pure CPU
 * and independent per event, so it can run on worker threads while the main
 * thread keeps the single-writer database transaction in ledger order.
 *
 * The pool is lazy: `workers <= 1` never starts a thread and decodes inline,
 * which keeps the default path (and tests) simple. Worker threads are only
 * spawned when concurrency above one is configured.
 */

export type RawEvent = Parameters<typeof decodeEvent>[0];

export type WorkerPoolLogger = {
  warn(obj: Record<string, unknown>, msg: string): void;
};

type Pending = {
  resolve: (decoded: (DecodedEvent | null)[]) => void;
  reject: (err: Error) => void;
};

type Slot = {
  worker: Worker;
  busy: boolean;
  pending: Pending | null;
};

export type DecodeWorkerPoolOptions = {
  /** Number of worker threads; clamped to at least 1. */
  workers: number;
  /** Optional logger used when the pool falls back to inline decoding. */
  log?: WorkerPoolLogger;
  /** Override the worker script; used only to test the fallback path. */
  workerSource?: string;
};

type DecodeRequest = {
  id: number;
  events: string[];
  /** Mapping of event name to topic field names, supplied by the main thread. */
  topicFields: typeof TOPIC_FIELDS;
};

type DecodeResponse = {
  id: number;
  decoded: (DecodedEvent | null)[];
  error?: string;
};

/**
 * Inline worker script. Kept as source so the same code runs from the
 * TypeScript source under vitest and from the compiled `dist` build without
 * needing a TypeScript loader inside the worker.
 *
 * It mirrors `decodeEvent` exactly; the test suite compares worker and inline
 * decoding to catch drift.
 */
const WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
const { scValToNative, xdr } = require('@stellar/stellar-sdk');

function toScVal(input) {
  if (typeof input === 'string') return xdr.ScVal.fromXDR(input, 'base64');
  return input;
}

function nativeOf(input) {
  try {
    return scValToNative(toScVal(input));
  } catch {
    return null;
  }
}

function decode(raw, topicFields) {
  const topics = (raw.topic ?? []).map(nativeOf);
  const name = topics[0];
  if (typeof name !== 'string') return null;
  const topicNames = topicFields[name] ?? [];
  const fields = {};
  topicNames.forEach((field, i) => {
    fields[field] = topics[i + 1];
  });
  const data = nativeOf(raw.value);
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    Object.assign(fields, data);
  }
  return {
    name,
    fields,
    contractId: String(raw.contractId),
    txHash: typeof raw.txHash === 'string' ? raw.txHash : '',
    ledger: raw.ledger,
    ledgerClosedAt: new Date(raw.ledgerClosedAt),
    id: raw.id,
  };
}

parentPort.on('message', (request) => {
  const response = { id: request.id, decoded: [] };
  try {
    response.decoded = request.events.map((raw) => {
      try {
        return decode(JSON.parse(raw), request.topicFields);
      } catch {
        return null;
      }
    });
  } catch (err) {
    response.error = err instanceof Error ? err.message : String(err);
  }
  parentPort.postMessage(response);
});
`;

/**
 * Splits `items` into at most `parts` contiguous chunks.
 * Empty input produces an empty array; fewer items than parts produces one
 * chunk per item, so every worker gets work when there is work to share.
 */
export function splitIntoChunks<T>(items: readonly T[], parts: number): T[][] {
  if (items.length === 0) return [];
  const count = Math.max(1, Math.min(parts, items.length));
  const chunks: T[][] = [];
  let start = 0;
  for (let i = 0; i < count; i += 1) {
    const size = Math.floor(items.length / count) + (i < items.length % count ? 1 : 0);
    chunks.push(items.slice(start, start + size));
    start += size;
  }
  return chunks;
}

/** Inline decode used for `workers <= 1` and as a fallback when workers fail. */
export function decodeRawEventsInline(raw: readonly RawEvent[]): (DecodedEvent | null)[] {
  return raw.map((event) => {
    try {
      return decodeEvent(event);
    } catch {
      return null;
    }
  });
}

export class DecodeWorkerPool {
  private readonly slots: Slot[] = [];
  private readonly workerCount: number;
  private readonly log: WorkerPoolLogger | undefined;
  private readonly workerSource: string;
  private nextId = 1;
  private closed = false;
  private fallbackWarned = false;

  constructor(opts: DecodeWorkerPoolOptions) {
    this.workerCount = Math.max(1, Math.floor(opts.workers));
    this.log = opts.log;
    this.workerSource = opts.workerSource ?? WORKER_SOURCE;
  }

  get concurrency(): number {
    return this.workerCount;
  }

  /**
   * Decodes a batch of raw RPC events, preserving the input order.
   *
   * With one configured worker, or a batch of one event, this runs inline and
   * never starts a thread. With more workers, contiguous chunks are sent to
   * each idle thread; results are flattened back in input order so the
   * projection pass sees the same sequence as before.
   */
  async decode(raw: readonly RawEvent[]): Promise<(DecodedEvent | null)[]> {
    if (raw.length === 0) return [];
    if (this.workerCount <= 1 || raw.length === 1) return decodeRawEventsInline(raw);
    if (this.closed) return decodeRawEventsInline(raw);

    try {
      this.ensureWorkers();
      const chunks = splitIntoChunks(raw, this.workerCount);
      // Serialise on the main thread once; structured clone would otherwise
      // copy ScVal objects, and base64 XDR is both cheaper and stable across
      // Stellar SDK versions.
      const payloads = chunks.map((chunk) => chunk.map((event) => serializeRaw(event)));
      const results = await Promise.all(payloads.map((events) => this.dispatch(events)));
      const flattened: (DecodedEvent | null)[] = [];
      for (const chunk of results) flattened.push(...chunk);
      return flattened;
    } catch (err) {
      // A broken worker must not stall indexing: decode inline and keep the
      // cursor moving. Warn once so an operator sees the degraded mode.
      if (!this.fallbackWarned) {
        this.fallbackWarned = true;
        this.log?.warn(
          { err, workers: this.workerCount },
          'event decode workers failed; falling back to inline decoding',
        );
      }
      this.terminateAll();
      return decodeRawEventsInline(raw);
    }
  }

  /** Terminates every worker thread. Safe to call more than once. */
  async close(): Promise<void> {
    this.closed = true;
    const slots = this.slots.splice(0);
    for (const slot of slots) {
      slot.pending?.reject(new Error('event decode worker pool closed'));
      slot.pending = null;
      await slot.worker.terminate().catch(() => undefined);
    }
  }

  private ensureWorkers(): void {
    if (this.slots.length > 0) return;
    for (let i = 0; i < this.workerCount; i += 1) {
      const worker = new Worker(this.workerSource, { eval: true });
      // A worker must not keep the process (or a test run) alive on its own.
      worker.unref();
      const slot: Slot = { worker, busy: false, pending: null };
      worker.on('message', (message: DecodeResponse) => this.onMessage(slot, message));
      worker.on('error', (err) => this.onWorkerFailure(slot, err));
      worker.on('exit', (code) => {
        if (code !== 0 && !this.closed) {
          this.onWorkerFailure(slot, new Error(`decode worker exited with code ${code}`));
        }
      });
      this.slots.push(slot);
    }
  }

  private dispatch(events: string[]): Promise<(DecodedEvent | null)[]> {
    const slot = this.slots.find((candidate) => !candidate.busy);
    if (!slot) return Promise.reject(new Error('no idle decode worker'));
    const id = this.nextId++;
    const request: DecodeRequest = { id, events, topicFields: TOPIC_FIELDS };
    return new Promise((resolve, reject) => {
      slot.busy = true;
      slot.pending = { resolve, reject };
      slot.worker.postMessage(request);
    });
  }

  private onMessage(slot: Slot, message: DecodeResponse): void {
    const pending = slot.pending;
    if (!pending) return;
    slot.pending = null;
    slot.busy = false;
    if (message.error !== undefined) {
      pending.reject(new Error(message.error));
      return;
    }
    pending.resolve(message.decoded);
  }

  private onWorkerFailure(slot: Slot, err: Error): void {
    const pending = slot.pending;
    slot.pending = null;
    slot.busy = false;
    pending?.reject(err);
    void slot.worker.terminate().catch(() => undefined);
    const index = this.slots.indexOf(slot);
    if (index >= 0) this.slots.splice(index, 1);
  }

  private terminateAll(): void {
    const slots = this.slots.splice(0);
    for (const slot of slots) {
      void slot.worker.terminate().catch(() => undefined);
    }
  }
}

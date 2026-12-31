import type { rpc } from '@stellar/stellar-sdk';

/** The one RPC method the pager needs, so tests can pass a fake. */
export type EventSource = Pick<rpc.Server, 'getEvents'>;

export type CollectedEvents = {
  events: rpc.Api.EventResponse[];
  /**
   * Highest ledger whose events are all in `events`. The caller may
   * persist this as its cursor; nothing at or below it will be missed.
   */
  throughLedger: number;
  /**
   * True when the range was left unfinished — the page budget ran out while
   * still producing full pages, or the page that ended it reported a
   * `latestLedger` behind events earlier pages had returned. Either way
   * there is more to fetch, and the caller can poll again immediately
   * instead of sleeping.
   */
  hasMore: boolean;
};

export type CollectOptions = {
  startLedger: number;
  contractIds: readonly string[];
  pageSize?: number;
  /** Upper bound on RPC round trips per call, so one tick stays bounded. */
  maxPages?: number;
};

/**
 * Collects every contract event from `startLedger` onwards, following the
 * RPC cursor across pages.
 *
 * A single `getEvents` call returns at most `pageSize` events. Advancing
 * the indexer to `latestLedger` after only the first page would silently
 * drop everything past it, so this keeps paging until a short page says
 * the range is drained.
 *
 * If `maxPages` is reached first, the range is not drained. Events in the
 * last ledger seen may be split across the page boundary, so that ledger
 * is dropped from the result and `throughLedger` stops just before it; the
 * next call starts there and picks up the whole ledger again.
 *
 * The same drop applies when a page behind `throughLedger` turns up in the
 * result, which is what a failover onto a lagging endpoint produces: the
 * cursor it hands back says nothing about ledgers it has not indexed, so
 * events past it wait for a cycle whose cursor does cover them.
 */
export async function collectEvents(
  source: EventSource,
  { startLedger, contractIds, pageSize = 200, maxPages = 50 }: CollectOptions,
): Promise<CollectedEvents> {
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [...contractIds] }];

  let res = await source.getEvents({ startLedger, filters, limit: pageSize });
  const events = [...res.events];
  let pages = 1;

  while (res.events.length >= pageSize) {
    if (pages >= maxPages) {
      // A full page is never empty, so the last event always exists.
      const lastLedger = events[events.length - 1]!.ledger;
      if (lastLedger <= startLedger) {
        // Every event so far is in one ledger and it still did not fit.
        // Dropping it would loop forever, so fail loudly instead.
        throw new Error(
          `ledger ${lastLedger} holds more than ${pageSize * maxPages} indexed events; ` +
            'raise maxPages',
        );
      }
      return {
        events: events.filter((e) => e.ledger < lastLedger),
        throughLedger: lastLedger - 1,
        hasMore: true,
      };
    }
    res = await source.getEvents({ cursor: res.cursor, filters, limit: pageSize });
    events.push(...res.events);
    pages += 1;
  }

  // The loop only exits on a short page, so the range is drained as far as
  // that response's `latestLedger` reaches. It can reach less than the
  // ledgers the earlier pages of this same range returned: a failover onto a
  // lagging endpoint hands the cursor to a server that has not indexed them
  // yet and reports a `latestLedger` behind them. Those events are dropped
  // rather than applied, because the cursor this call reports cannot cover
  // them — applying them anyway would leave the next cycle to apply them
  // again, and the read model's counters and the webhook outbox would each
  // record the same fact twice.
  //
  // "As far as `latestLedger` reaches" is only true when the RPC scanned
  // that far. stellar-rpc scans a bounded range per request (10,000 ledgers
  // on the public testnet endpoint) and says where it stopped in the
  // response cursor, so a short (even empty) page from far behind the tip
  // covers only up to that cursor. Moving to `latestLedger` there would skip
  // every ledger between the two.
  const drained = events.filter((e) => e.ledger <= res.latestLedger);
  const scannedThrough = cursorLedger(res.cursor);
  const lastEvent = drained.length > 0 ? drained[drained.length - 1]!.ledger : 0;
  const throughLedger =
    scannedThrough === undefined
      ? res.latestLedger
      : Math.min(res.latestLedger, Math.max(scannedThrough, lastEvent, startLedger - 1));
  return {
    events: drained,
    throughLedger,
    hasMore: drained.length < events.length || throughLedger < res.latestLedger,
  };
}

/**
 * The ledger an RPC event cursor points into, or `undefined` if the cursor
 * is not in stellar-rpc's `<19-digit TOID>-<event index>` form. A TOID keeps
 * the ledger sequence in its high 32 bits; the end-of-scan cursor is the
 * last possible position of the last ledger scanned, so every event in that
 * ledger has been returned.
 */
export function cursorLedger(cursor: string | undefined): number | undefined {
  const m = /^(\d{19})-\d+$/.exec(cursor ?? '');
  if (!m) return undefined;
  return Number(BigInt(m[1]!) >> 32n);
}

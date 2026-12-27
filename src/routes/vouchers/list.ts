import type { FastifyInstance, FastifyReply } from 'fastify';

import { amountKey, decimalString } from '../../lib/amounts.js';
import {
  decodeCursor,
  decodeSortCursor,
  deprecateOffset,
  encodeCursor,
  encodeSortCursor,
  nextPageLink,
} from '../../lib/cursor.js';
import { ApiError } from '../../lib/errors.js';
import { applyFields, parseFields } from '../../lib/fields.js';
import { isRefundable, isSettleable } from '../../lib/lifecycle.js';
import { LIST_ROUTE_RATE_LIMIT } from '../../lib/rate-limits.js';
import { serviceLabels } from '../../lib/services.js';
import { matchesByOriginalVoucherId } from '../../lib/sponsors.js';
import * as voucherRepository from '../../repositories/vouchers.js';
import type { VoucherFilter, VoucherRow, VoucherSort } from '../../repositories/vouchers.js';
import { parseWithin, voucherSelect } from './query.js';
import { serialise, serialisePage } from './serialiser.js';
import type { Include } from './schema.js';
import { dueQuery, listQuery, VOUCHER_FIELDS, voucherOrder } from './schema.js';

/**
 * One page of `GET /vouchers?sort=updated` (#234), the incremental-sync walk.
 *
 * The cursor is a sort cursor carrying `(updatedAt, id)` and the direction it
 * was issued for; a cursor from the default `createdAt` walk, or from the
 * other direction, is a 400 rather than a page that silently skips rows.
 * With a cursor, `offset` does not apply: the keyset already says where the
 * page starts.
 */
async function pageByUpdated(
  url: string,
  reply: FastifyReply,
  filter: VoucherFilter,
  order: 'asc' | 'desc',
  options: {
    cursor: string | undefined;
    limit: number;
    offset: number;
    fieldSet: string[] | null;
    includes: ReadonlySet<Include>;
    count: boolean;
  },
) {
  const { cursor, limit, offset, fieldSet, includes, count } = options;
  let after: { updatedAt: Date; id: string } | undefined;
  if (cursor) {
    const decoded = decodeSortCursor(cursor);
    const at = decoded ? new Date(decoded.value) : null;
    if (!decoded || !at || Number.isNaN(at.getTime())) {
      throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
    }
    if (decoded.sort !== 'updated' || decoded.order !== order) {
      throw new ApiError(400, 'invalid_cursor', 'Cursor belongs to another sort order');
    }
    after = { updatedAt: at, id: decoded.id };
  }

  const [rows, total] = await Promise.all([
    voucherRepository.listVouchersByUpdate({
      filter,
      select: voucherSelect(fieldSet, 'updated'),
      order,
      take: limit + 1,
      after,
      skip: after ? 0 : offset,
    }),
    // #247: over the same filters as the page, without the cursor predicate.
    count ? voucherRepository.countVouchers(filter) : Promise.resolve(undefined),
  ]);

  const hasNext = rows.length > limit;
  const page = hasNext ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor =
    // `voucherSelect(fieldSet, 'updated')` always reads the keyset column.
    hasNext && last ? encodeSortCursor(last.updatedAt!, last.id, 'updated', order) : null;
  const link = nextPageLink(url, nextCursor);
  if (link) reply.header('link', link);
  const vouchers = await serialisePage(page, includes, fieldSet);
  return {
    ...(total === undefined ? {} : { total }),
    limit,
    ...(cursor ? {} : { offset }),
    nextCursor,
    vouchers: fieldSet ? vouchers.map((v) => applyFields(v, fieldSet)) : vouchers,
  };
}

/**
 * The cursor after `last` in this ordering. The historical newest-first walk
 * keeps its original format; every other ordering records which one it is, so
 * it cannot be resumed as a different walk and skip rows (#424).
 */
// `sort=updated` is answered by `pageByUpdated`, which builds its own
// `(updatedAt, id)` cursor (#234); this walk never sees it, and excluding
// it here lets `last[sort]` stay a checked index into `VoucherRow`.
function voucherCursor(
  last: VoucherRow,
  sort: Exclude<VoucherSort, 'updated'>,
  order: 'asc' | 'desc',
): string {
  if (sort === 'createdAt' && order === 'desc') return encodeCursor(last.createdAt, last.id);
  const value = sort === 'amount' ? amountKey(decimalString(last.amount)) : last[sort];
  return encodeSortCursor(value, last.id, sort, order);
}

/** The sort value and id a cursor points after, or a 400 for the wrong walk. */
function readVoucherCursor(cursor: string, sort: VoucherSort, order: 'asc' | 'desc') {
  const sorted = decodeSortCursor(cursor);
  const legacy = sorted ? null : decodeCursor(cursor);
  const issuedFor = sorted ? `${sorted.sort} ${sorted.order}` : 'createdAt desc';
  const raw = sorted?.value ?? legacy?.createdAt;
  const id = sorted?.id ?? legacy?.id;
  const value = raw === undefined ? undefined : sort === 'amount' ? raw : new Date(raw);
  if (
    id === undefined ||
    value === undefined ||
    issuedFor !== `${sort} ${order}` ||
    (value instanceof Date && Number.isNaN(value.getTime()))
  ) {
    throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
  }
  return { id, value };
}

export function registerVoucherList(app: FastifyInstance): void {
  app.get(
    '/vouchers',
    {
      // Documented without a querystring schema: the filters are validated
      // by `listQuery` in the handler, where a cross-field refinement
      // (minAmount <= maxAmount) cannot be expressed as JSON Schema anyway.
      schema: {
        summary: 'List vouchers, optionally embedding their receipt and clinic',
        description:
          'Accepts ?include=receipt,provider. `receipt` embeds the same object ' +
          'GET /receipts/{voucherId} serves (null before settlement); ' +
          '`provider` embeds the full clinic record GET /providers/{address} ' +
          'serves in place of the address/name/country summary. Both are read ' +
          'for the whole page in a fixed number of queries, never one per row. ' +
          'Filters (at least one is required): `funder`, `provider`, `beneficiaryRef`, ' +
          '`ids` (comma-separated, at most 50; found rows are returned in ascending id ' +
          'order and unknown ids are ignored), ' +
          '`serviceCode` (non-negative integer), `status`, `createdFrom`/`createdTo`, ' +
          '`minAmount`/`maxAmount`, `attester` (a Stellar account address), ' +
          '`disputeOutcome` (`Funder` or `Provider`), `disputeReason` (the integer ' +
          'reason code) and `updatedSince` (ISO 8601, inclusive). ' +
          '`sort=createdAt|expiresAt|amount|updated`; `updated` pages ' +
          'by `(updatedAt, id)`, oldest change first unless `order=desc`, and its ' +
          '`nextCursor` is bound to that sort and order.',
      },
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
    },
    async (req, reply) => {
      const parsed = listQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const {
        funder,
        provider,
        beneficiaryRef,
        ids,
        serviceCode,
        status,
        createdFrom,
        createdTo,
        minAmount,
        maxAmount,
        attester,
        disputeOutcome,
        disputeReason,
        updatedSince,
        sort,
        cursor,
        limit,
        offset,
        fields,
        include,
        count,
      } = parsed.data;
      const order = voucherOrder(sort, parsed.data.order);

      const includes = new Set<Include>(include ?? []);
      const fieldSet = parseFields(fields, VOUCHER_FIELDS, 'GET /vouchers');
      const project = <T extends Record<string, unknown>>(rows: T[]): Partial<T>[] =>
        fieldSet ? rows.map((r) => applyFields(r, fieldSet)) : rows;

      if (
        !funder &&
        !provider &&
        !beneficiaryRef &&
        !ids &&
        serviceCode === undefined &&
        !status &&
        !createdFrom &&
        !createdTo &&
        !minAmount &&
        !maxAmount &&
        !attester &&
        !disputeOutcome &&
        disputeReason === undefined &&
        !updatedSince
      ) {
        throw new ApiError(
          400,
          'filter_required',
          'Provide at least one of: funder, provider, beneficiaryRef, ids, serviceCode, status, createdFrom, createdTo, minAmount, maxAmount, attester, disputeOutcome, disputeReason, updatedSince',
        );
      }

      const filter: VoucherFilter = {
        funder,
        provider,
        beneficiaryRef,
        serviceCode,
        status,
        createdFrom: createdFrom ? new Date(createdFrom) : undefined,
        createdTo: createdTo ? new Date(createdTo) : undefined,
        minAmount,
        maxAmount,
        attester,
        disputeOutcome,
        disputeReason,
        updatedSince: updatedSince ? new Date(updatedSince) : undefined,
      };

      // #235: a known set of ids is answered as one lookup, in id order, with
      // the normal list shape. Unknown ids are dropped by the repository.
      if (ids) {
        const rows = await voucherRepository.listVouchersByIds(
          ids,
          voucherSelect(fieldSet),
          filter,
        );
        const vouchers = project(await serialisePage(rows, includes, fieldSet));
        return {
          ...(count ? { total: rows.length } : {}),
          limit,
          offset: 0,
          vouchers,
        };
      }

      if (sort === 'updated') {
        return pageByUpdated(req.url, reply, filter, order, {
          cursor,
          limit,
          offset,
          fieldSet,
          includes,
          count,
        });
      }

      if (cursor) {
        const rows = await voucherRepository.listVouchersAfter({
          filter,
          after: readVoucherCursor(cursor, sort, order),
          sort,
          order,
          select: voucherSelect(fieldSet),
          take: limit + 1,
        });
        const hasNext = rows.length > limit;
        const page = hasNext ? rows.slice(0, limit) : rows;
        const last = page[page.length - 1];
        const nextCursor = hasNext && last ? voucherCursor(last, sort, order) : null;
        const link = nextPageLink(req.url, nextCursor);
        if (link) reply.header('link', link);
        // #247: a keyset page does not count unless asked, because that would
        // be a second aggregate query on every page. The count uses the same
        // filters as the page, without the cursor predicate.
        const total = count ? await voucherRepository.countVouchers(filter) : undefined;
        return {
          ...(total === undefined ? {} : { total }),
          limit,
          nextCursor,
          vouchers: project(await serialisePage(page, includes, fieldSet)),
        };
      }

      deprecateOffset(req.query, reply);
      const [rows, total] = await Promise.all([
        voucherRepository.listVouchers({
          filter,
          select: voucherSelect(fieldSet),
          sort,
          order,
          take: limit + 1,
          skip: offset,
        }),
        // #247: skipped entirely unless `?count=true` asked for it.
        count ? voucherRepository.countVouchers(filter) : Promise.resolve(undefined),
      ]);

      const hasNext = rows.length > limit;
      const page = hasNext ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      // Always present on the last offset page too: an absent value is null
      // under the API field-presence policy, never an omitted key.
      const nextCursor = hasNext && last ? voucherCursor(last, sort, order) : null;
      const link = nextPageLink(req.url, nextCursor);
      if (link) reply.header('link', link);
      return {
        ...(total === undefined ? {} : { total }),
        limit,
        offset,
        nextCursor,
        vouchers: project(await serialisePage(page, includes, fieldSet)),
      };
    },
  );
}

export function registerVoucherDue(app: FastifyInstance): void {
  app.get('/vouchers/due', { config: { rateLimit: LIST_ROUTE_RATE_LIMIT } }, async (req) => {
    const parsed = dueQuery.safeParse(req.query);
    if (!parsed.success) {
      throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
    }
    const { funder, provider, within } = parsed.data;

    if (!funder && !provider) {
      throw new ApiError(400, 'filter_required', 'Provide at least one of: funder, provider');
    }

    const now = Date.now();
    const deadline = parseWithin(within, now);

    const rows = await voucherRepository.listVouchersByExpiry({
      funder,
      provider,
      status: ['Funded', 'Claimed', 'Attested'],
    });

    const due = rows.filter((v) => {
      const timing = {
        status: v.status,
        expiresAt: v.expiresAt,
        disputeDeadline: v.disputeDeadline,
      };
      return isRefundable(timing, deadline) || isSettleable(timing, deadline);
    });

    const [labels, matches] = await Promise.all([
      serviceLabels(due),
      matchesByOriginalVoucherId(due.map((v) => v.id)),
    ]);

    return {
      total: due.length,
      vouchers: due.map((v) => serialise(v, labels, matches.get(v.id) ?? null)),
    };
  });
}

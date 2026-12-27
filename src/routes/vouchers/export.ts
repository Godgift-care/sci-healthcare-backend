import { Readable } from 'node:stream';

import type { FastifyInstance, FastifyReply } from 'fastify';

import { decimalString, fromBaseUnits } from '../../lib/amounts.js';
import { csvRow } from '../../lib/csv.js';
import { ApiError } from '../../lib/errors.js';
import { isRefundable, isSettleable, refundableAt } from '../../lib/lifecycle.js';
import { serviceKey, serviceLabels } from '../../lib/services.js';
import * as voucherRepository from '../../repositories/vouchers.js';
import type { VoucherFilter } from '../../repositories/vouchers.js';
import { csvQuery, exportQuery } from './schema.js';

/** Columns exported as CSV. Deliberately no beneficiary reference. */
const CSV_COLUMNS = [
  'id',
  'funder',
  'providerAddress',
  'providerName',
  'providerCountry',
  'serviceCode',
  'serviceLabel',
  'amount',
  'amountDisplay',
  'status',
  'createdAt',
  'expiresAt',
  'claimedAt',
  'attestedAt',
  'disputeDeadline',
  'disputeReason',
  'settledNet',
  'settledFee',
  'refundableAt',
  'isSettleable',
  'isRefundable',
];

/** Rows fetched per database round trip; keeps export memory flat. */
const CSV_BATCH_SIZE = 500;

/**
 * The same vouchers as JSON `GET /vouchers`, as a streamed CSV download.
 *
 * At least one filter is required here too, so the export cannot become
 * an unauthenticated dump of every voucher. Rows are read in batches with
 * a cursor and written out as they arrive: the whole export never has to
 * fit in memory, however many rows match. There is deliberately no
 * beneficiary reference column.
 */
export function registerVoucherCsv(app: FastifyInstance): void {
  app.get('/vouchers.csv', async (req, reply) => {
    const parsed = csvQuery.safeParse(req.query);
    if (!parsed.success) {
      throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
    }
    const { funder, provider, beneficiaryRef, serviceCode, status } = parsed.data;
    return sendVoucherCsv(reply, { funder, provider, beneficiaryRef, serviceCode, status }, [
      'funder',
      'provider',
      'beneficiaryRef',
      'serviceCode',
      'status',
    ]);
  });

  /**
   * `GET /vouchers/export?format=csv` (#433) — the promised reporting path.
   *
   * Same streamed rows, same filters as `GET /vouchers` (including the
   * created range and amount band the older `.csv` spelling never took),
   * and the same filter requirement: an unfiltered export would be a dump
   * of every programme's vouchers behind one unauthenticated URL, which is
   * the walk both export routes refuse. A programme manager scopes the
   * download with their funder or a clinic, as they already scope the JSON
   * list. `format` defaults to `csv` and rejects anything else.
   */
  app.get(
    '/vouchers/export',
    {
      schema: {
        tags: ['vouchers'],
        summary: 'Export vouchers as CSV for reporting',
        description:
          'Streams the filtered vouchers as RFC 4180 CSV (the same rows and columns ' +
          'as GET /vouchers.csv). Accepts format=csv (the only format, and the ' +
          'default) plus the funder, provider, beneficiaryRef, status, createdFrom, ' +
          'createdTo, minAmount and maxAmount filters; at least one filter is ' +
          'required. Rows stream in batches, so the export never has to fit in ' +
          'memory. There is deliberately no beneficiary reference column.',
      },
    },
    async (req, reply) => {
      const parsed = exportQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const {
        funder,
        provider,
        beneficiaryRef,
        status,
        createdFrom,
        createdTo,
        minAmount,
        maxAmount,
      } = parsed.data;
      return sendVoucherCsv(
        reply,
        {
          funder,
          provider,
          beneficiaryRef,
          status,
          createdFrom,
          createdTo,
          minAmount,
          maxAmount,
        },
        [
          'funder',
          'provider',
          'beneficiaryRef',
          'status',
          'createdFrom',
          'createdTo',
          'minAmount',
          'maxAmount',
        ],
      );
    },
  );
}

type ExportFilters = {
  funder?: string | undefined;
  provider?: string | undefined;
  beneficiaryRef?: string | undefined;
  serviceCode?: number | undefined;
  status?: readonly string[] | undefined;
  createdFrom?: string | undefined;
  createdTo?: string | undefined;
  minAmount?: string | undefined;
  maxAmount?: string | undefined;
};

/** The filter gate and streamed download both export spellings share. */
function sendVoucherCsv(
  reply: FastifyReply,
  filters: ExportFilters,
  filterNames: readonly string[],
) {
  const { funder, provider, beneficiaryRef, serviceCode, status } = filters;
  const { createdFrom, createdTo, minAmount, maxAmount } = filters;

  if (
    !funder &&
    !provider &&
    !beneficiaryRef &&
    serviceCode === undefined &&
    !status &&
    !createdFrom &&
    !createdTo &&
    !minAmount &&
    !maxAmount
  ) {
    throw new ApiError(
      400,
      'filter_required',
      `Provide at least one of: ${filterNames.join(', ')}`,
    );
  }

  const filter: VoucherFilter = {
    funder,
    provider,
    beneficiaryRef,
    serviceCode,
    status,
    ...(createdFrom ? { createdFrom: new Date(createdFrom) } : {}),
    ...(createdTo ? { createdTo: new Date(createdTo) } : {}),
    ...(minAmount ? { minAmount } : {}),
    ...(maxAmount ? { maxAmount } : {}),
  };

  reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', 'attachment; filename="vouchers.csv"')
    .header('cache-control', 'no-store');

  return reply.send(Readable.from(voucherCsv(filter), { objectMode: false }));
}

/**
 * Yields the CSV one line at a time. Rows are paged by voucher id, which is
 * unique and ordered, so a batch boundary can never skip or duplicate a row.
 */
async function* voucherCsv(filter: VoucherFilter): AsyncGenerator<string> {
  yield `${csvRow(CSV_COLUMNS)}\r\n`;

  let cursor: string | undefined;
  for (;;) {
    const batch = await voucherRepository.listVoucherBatch(filter, CSV_BATCH_SIZE, cursor);
    if (batch.length === 0) return;

    const labels = await serviceLabels(batch);
    for (const v of batch) {
      const amount = decimalString(v.amount);
      yield `${csvRow([
        v.id,
        v.funder,
        v.providerAddress,
        v.provider.name,
        v.provider.country,
        v.serviceCode,
        labels.get(serviceKey(v.providerAddress, v.serviceCode)) ?? null,
        amount,
        fromBaseUnits(amount),
        v.status,
        v.createdAt,
        v.expiresAt,
        v.claimedAt,
        v.attestedAt,
        v.disputeDeadline,
        v.disputeReason,
        v.settledNet === null ? null : decimalString(v.settledNet),
        v.settledFee === null ? null : decimalString(v.settledFee),
        refundableAt(v),
        isSettleable(v),
        isRefundable(v),
      ])}\r\n`;
    }

    if (batch.length < CSV_BATCH_SIZE) return;
    cursor = batch[batch.length - 1]!.id;
  }
}

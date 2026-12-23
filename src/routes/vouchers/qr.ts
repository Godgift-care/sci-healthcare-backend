import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { prisma } from '../../db.js';
import { ApiError } from '../../lib/errors.js';
import { voucherClaimUrl, voucherQrPng, voucherQrSvg } from '../../lib/voucher-qr.js';

const qrQuery = z.object({
  /** Default SVG keeps `?format=` optional and works in an `<img>` directly. */
  format: z.enum(['svg', 'png']).default('svg'),
});

/** A filename-safe voucher id for the inline Content-Disposition header. */
function safeFilename(id: string): string {
  return id.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
}

export function registerVoucherQr(app: FastifyInstance): void {
  app.get(
    '/vouchers/:id/qr',
    {
      schema: {
        summary: 'QR code for a voucher claim URL',
        description:
          'Returns a scannable QR code encoding the public claim URL for this voucher. ' +
          'The default response is SVG; pass `?format=png` for a PNG image. ' +
          'The QR code carries only the voucher id in the claim URL and never a beneficiary reference.',
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const parsed = qrQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }

      const voucher = await prisma.voucher.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!voucher) {
        throw new ApiError(404, 'voucher_not_found', 'Voucher not found');
      }

      const claimUrl = voucherClaimUrl(voucher.id);
      const filename = `voucher-${safeFilename(voucher.id)}`;

      if (parsed.data.format === 'svg') {
        const svg = await voucherQrSvg(claimUrl);
        return reply
          .header('content-type', 'image/svg+xml; charset=utf-8')
          .header('content-disposition', `inline; filename="${filename}.svg"`)
          .send(svg);
      }

      const png = await voucherQrPng(claimUrl);
      return reply
        .header('content-type', 'image/png')
        .header('content-disposition', `inline; filename="${filename}.png"`)
        .send(png);
    },
  );
}

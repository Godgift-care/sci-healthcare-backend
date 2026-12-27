import QRCode from 'qrcode';

import { env } from '../env.js';

/** Formats `GET /vouchers/:id/qr` can return. */
export type QrFormat = 'svg' | 'png';

/** Shared rendering settings, so SVG and PNG encode the same symbol. */
export const QR_ERROR_CORRECTION = 'M' as const;
export const QR_MARGIN = 2;
export const QR_WIDTH = 512;

/**
 * The public claim link encoded in a voucher QR code.
 *
 * `CLAIM_URL_BASE` is the frontend claim page, not this API: the API is
 * read-only and a claim is a transaction signed in the patient's wallet. The
 * voucher id is percent-encoded, and trailing slashes on the configured base
 * are removed so the path cannot double up.
 */
export function voucherClaimUrl(id: string, base: string = env.CLAIM_URL_BASE): string {
  return `${base.replace(/\/+$/, '')}/${encodeURIComponent(id)}`;
}

/** Renders the voucher's claim URL as an SVG string. */
export async function voucherQrSvg(claimUrl: string): Promise<string> {
  return QRCode.toString(claimUrl, {
    type: 'svg',
    errorCorrectionLevel: QR_ERROR_CORRECTION,
    margin: QR_MARGIN,
    width: QR_WIDTH,
  });
}

/** Renders the voucher's claim URL as a PNG buffer. */
export async function voucherQrPng(claimUrl: string): Promise<Buffer> {
  return QRCode.toBuffer(claimUrl, {
    type: 'png',
    errorCorrectionLevel: QR_ERROR_CORRECTION,
    margin: QR_MARGIN,
    width: QR_WIDTH,
  });
}

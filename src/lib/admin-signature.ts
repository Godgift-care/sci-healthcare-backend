import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Request signing for admin endpoints (#475).
 *
 * Every admin HTTP call must carry:
 *
 *   X-Admin-Timestamp: Unix time in seconds (for replay protection)
 *   X-Admin-Signature: hex HMAC-SHA256 of `${timestamp}.${rawBody}`
 *
 * The timestamp is part of the signed bytes, so changing either the body or
 * the timestamp invalidates the signature. The signature covers the exact raw
 * request body bytes — never the re-serialised JSON — so clients must sign
 * what they send. Multiple comma-separated secrets are supported for rotation:
 * every configured key can verify, and the newest key should be used to sign.
 */

/** Header carrying the hex HMAC-SHA256 over `${timestamp}.${rawBody}`. */
export const ADMIN_SIGNATURE_HEADER = 'x-admin-signature';

/** Header carrying the Unix timestamp (seconds) bound into the signature. */
export const ADMIN_TIMESTAMP_HEADER = 'x-admin-timestamp';

/** Maximum accepted clock skew for a signed admin request, in seconds. */
export const ADMIN_SIGNATURE_TOLERANCE_SECONDS = 300;

/** Minimum length of an admin signing secret, matching webhook secrets. */
export const MIN_ADMIN_SECRET_LENGTH = 16;

export type AdminSignatureFailure = {
  ok: false;
  code: 'admin_signature_required' | 'admin_signature_invalid';
  message: string;
};

export type AdminSignatureResult = { ok: true } | AdminSignatureFailure;

/** Splits and validates comma-separated admin signing secrets. */
export function parseAdminSecrets(value: string): string[] {
  const seen = new Set<string>();
  const secrets: string[] = [];
  for (const raw of value.split(',')) {
    const secret = raw.trim();
    if (secret === '' || seen.has(secret)) continue;
    if (secret.length < MIN_ADMIN_SECRET_LENGTH) {
      throw new Error(
        `ADMIN_SIGNING_SECRET must be at least ${MIN_ADMIN_SECRET_LENGTH} characters (got ${secret.length})`,
      );
    }
    seen.add(secret);
    secrets.push(secret);
  }
  return secrets;
}

/** The exact bytes that are signed: `${timestamp}.${body}`. */
export function adminSignaturePayload(timestamp: string, body: string): string {
  return `${timestamp}.${body}`;
}

/**
 * Signs a raw request body for an admin call. Returns lowercase hex, which is
 * what `X-Admin-Signature` should carry (a `sha256=` prefix is accepted on
 * verification too).
 */
export function signAdminRequest(
  body: string,
  secret: string,
  timestamp: number | string = Math.floor(Date.now() / 1000),
): string {
  return createHmac('sha256', secret)
    .update(adminSignaturePayload(String(timestamp), body))
    .digest('hex');
}

/**
 * Verifies the signature headers against the raw body.
 *
 * Missing headers are `admin_signature_required`; a malformed, stale, wrong or
 * unknown-key signature is `admin_signature_invalid`. Comparison is constant
 * time for each configured secret.
 */
export function verifyAdminRequestSignature(input: {
  body: string;
  signature: string | string[] | undefined;
  timestamp: string | string[] | undefined;
  secrets: readonly string[];
  nowSeconds?: number;
  toleranceSeconds?: number;
}): AdminSignatureResult {
  const signatureHeader = Array.isArray(input.signature) ? input.signature[0] : input.signature;
  const timestampHeader = Array.isArray(input.timestamp) ? input.timestamp[0] : input.timestamp;

  if (!signatureHeader || !timestampHeader) {
    return {
      ok: false,
      code: 'admin_signature_required',
      message: 'Admin requests require X-Admin-Signature and X-Admin-Timestamp headers',
    };
  }

  if (!/^\d{1,12}$/.test(timestampHeader)) {
    return {
      ok: false,
      code: 'admin_signature_invalid',
      message: 'X-Admin-Timestamp must be a Unix timestamp in seconds',
    };
  }

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSeconds ?? ADMIN_SIGNATURE_TOLERANCE_SECONDS;
  if (Math.abs(now - Number(timestampHeader)) > tolerance) {
    return {
      ok: false,
      code: 'admin_signature_invalid',
      message: `X-Admin-Timestamp is outside the allowed ${tolerance}s window`,
    };
  }

  const supplied = signatureHeader
    .trim()
    .replace(/^sha256=/i, '')
    .toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(supplied)) {
    return {
      ok: false,
      code: 'admin_signature_invalid',
      message: 'X-Admin-Signature must be a hex HMAC-SHA256 digest',
    };
  }
  const suppliedBytes = Buffer.from(supplied, 'hex');

  let matched = false;
  for (const secret of input.secrets) {
    if (secret.length === 0) continue;
    const expected = createHmac('sha256', secret)
      .update(adminSignaturePayload(timestampHeader, input.body))
      .digest();
    if (timingSafeEqual(suppliedBytes, expected)) matched = true;
  }

  if (!matched) {
    return {
      ok: false,
      code: 'admin_signature_invalid',
      message: 'Admin request signature is invalid or was signed with an unknown key',
    };
  }

  return { ok: true };
}

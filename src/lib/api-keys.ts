import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const MAX_API_KEYS_PER_INTEGRATOR = 2;

export type ApiKeyHash = {
  name: string;
  hash: string;
  /** When set, the key stops being accepted after this instant (grace-period expiry). */
  expiresAt?: Date;
};

function isValidName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

/**
 * Issued keys are `sci_<43 base64url>_<6 character checksum>` (#418). The
 * checksum is an unkeyed CRC-32: it catches typos, truncation and casual
 * tampering before any comparison with the configured hashes. It is not a
 * signature, and someone who knows the scheme can compute it, so the hash
 * comparison is still what authenticates a key.
 */
export const API_KEY_PREFIX = 'sci_';
const CHECKSUMMED_KEY = /^sci_[A-Za-z0-9_-]{43}_[A-Za-z0-9_-]{6}$/;
/** Keys issued before the prefix are exactly this long and may start with anything. */
const LEGACY_GENERATED_KEY_LENGTH = 43;

/**
 * CRC-32 (IEEE) of the body, as 6 base64url characters. An error-detecting code
 * is all this needs to be; a cryptographic digest would suggest the checksum
 * protects the key, which it does not. Written out because `zlib.crc32` is
 * newer than the oldest Node release in `engines`.
 */
function checksum(body: string): string {
  let crc = 0xffffffff;
  for (const byte of Buffer.from(body)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  const digest = Buffer.alloc(4);
  digest.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return digest.toString('base64url');
}

/** True for a key that claims the current format but does not satisfy it. */
export function isMalformedApiKey(key: string): boolean {
  if (!key.startsWith(API_KEY_PREFIX) || key.length === LEGACY_GENERATED_KEY_LENGTH) return false;
  return !CHECKSUMMED_KEY.test(key) || key.slice(-6) !== checksum(key.slice(0, -7));
}

/** Parses an optional expiry value: ISO-8601 instant or unix seconds/ms. */
function parseExpiry(value: string): Date {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const number = Number(trimmed);
    // Treat small values as seconds, larger as milliseconds.
    return new Date(number < 10_000_000_000 ? number * 1000 : number);
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new Error('expiry must be an ISO-8601 instant or a unix timestamp');
  }
  return date;
}

export function parseApiKeyHashes(value: string): ApiKeyHash[] {
  if (value.trim() === '') return [];

  const entries = value.split(',').map((entry) => entry.trim());
  const counts = new Map<string, number>();
  const seenHashes = new Set<string>();

  return entries.map((entry) => {
    const parts = entry.split(':', 3);
    // name:hash or name:hash:expiry
    if (parts.length !== 2 && parts.length !== 3) {
      throw new Error('must be comma-separated name:sha256hex pairs');
    }
    const name = parts[0]!;
    const suppliedHash = parts[1]!;
    const expiryRaw = parts[2];

    if (name === '' || !isValidName(name) || !/^[a-fA-F0-9]{64}$/.test(suppliedHash)) {
      throw new Error('must be comma-separated name:sha256hex pairs');
    }

    const hash = suppliedHash.toLowerCase();
    if (seenHashes.has(hash)) throw new Error('must not contain duplicate API key hashes');
    seenHashes.add(hash);

    const count = (counts.get(name) ?? 0) + 1;
    if (count > MAX_API_KEYS_PER_INTEGRATOR) {
      throw new Error(
        `integrator "${name}" may have at most ${MAX_API_KEYS_PER_INTEGRATOR} active API keys`,
      );
    }
    counts.set(name, count);

    const result: ApiKeyHash = { name, hash };
    if (expiryRaw !== undefined && expiryRaw.trim() !== '') {
      result.expiresAt = parseExpiry(expiryRaw);
    }
    return result;
  });
}

/** Both the matched hash and the integrator name, for authenticated routes. */
export function apiKeyIdentityForHeader(
  header: string | string[] | undefined,
  configuredHashes: readonly ApiKeyHash[],
  now: Date = new Date(),
): ApiKeyHash | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 4096) return null;
  if (isMalformedApiKey(header)) return null;

  const suppliedHash = createHash('sha256').update(header).digest();
  let matched: ApiKeyHash | null = null;
  for (const configured of configuredHashes) {
    // A key past its grace-period expiry is no longer accepted. The comparison
    // still runs for every configured hash so the time taken does not reveal
    // which key matched.
    if (configured.expiresAt && configured.expiresAt.getTime() <= now.getTime()) continue;
    const expectedHash = Buffer.from(configured.hash, 'hex');
    if (timingSafeEqual(suppliedHash, expectedHash) && matched === null) {
      matched = configured;
    }
  }
  return matched;
}

export function apiKeyIdForHeader(
  header: string | string[] | undefined,
  configuredHashes: readonly ApiKeyHash[],
  now: Date = new Date(),
): string | null {
  return apiKeyIdentityForHeader(header, configuredHashes, now)?.hash ?? null;
}

export function createApiKeyCredential(name: string): { key: string; hash: string } {
  if (!isValidName(name)) {
    throw new Error(
      'integrator name must start with a letter or digit and use only letters, digits, ".", "_" or "-"',
    );
  }
  const body = `${API_KEY_PREFIX}${randomBytes(32).toString('base64url')}`;
  const key = `${body}_${checksum(body)}`;
  const hash = createHash('sha256').update(key).digest('hex');
  return { key, hash };
}

/** Create a credential with a grace-period expiry (for rotation without downtime). */
export function createApiKeyCredentialWithExpiry(
  name: string,
  expiresAt: Date,
): { key: string; hash: string; expiresAt: Date } {
  const credential = createApiKeyCredential(name);
  return { ...credential, expiresAt };
}

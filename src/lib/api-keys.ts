import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const MAX_API_KEYS_PER_INTEGRATOR = 2;

export type ApiKeyHash = {
  name: string;
  hash: string;
};

function isValidName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

export function parseApiKeyHashes(value: string): ApiKeyHash[] {
  if (value.trim() === '') return [];

  const entries = value.split(',').map((entry) => entry.trim());
  const counts = new Map<string, number>();
  const seenHashes = new Set<string>();

  return entries.map((entry) => {
    const separator = entry.indexOf(':');
    const name = entry.slice(0, separator);
    const suppliedHash = entry.slice(separator + 1);
    if (
      separator < 1 ||
      separator !== entry.lastIndexOf(':') ||
      !isValidName(name) ||
      !/^[a-fA-F0-9]{64}$/.test(suppliedHash)
    ) {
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

    return { name, hash };
  });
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

export function apiKeyIdForHeader(
  header: string | string[] | undefined,
  configuredHashes: readonly ApiKeyHash[],
): string | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 4096) return null;
  if (isMalformedApiKey(header)) return null;

  const suppliedHash = createHash('sha256').update(header).digest();
  let matchedHash: string | null = null;
  for (const configured of configuredHashes) {
    const expectedHash = Buffer.from(configured.hash, 'hex');
    if (timingSafeEqual(suppliedHash, expectedHash) && matchedHash === null) {
      matchedHash = configured.hash;
    }
  }
  return matchedHash;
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

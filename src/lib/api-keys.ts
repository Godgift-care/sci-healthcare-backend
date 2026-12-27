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
): ApiKeyHash | null {
  if (typeof header !== 'string' || header.length === 0 || header.length > 4096) return null;

  const suppliedHash = createHash('sha256').update(header).digest();
  let matched: ApiKeyHash | null = null;
  for (const configured of configuredHashes) {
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
  return apiKeyIdentityForHeader(header, configuredHashes)?.hash ?? null;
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

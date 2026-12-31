/**
 * Keeping patient references and other PII out of logs (#55, #448).
 *
 * `beneficiaryRef` is a stable pseudonym for a patient: anyone who can read
 * the logs can link every visit that reference appears in, and logs are kept
 * longer and shared more widely than the database. The reference therefore
 * never gets to appear in a log line, and the request URL is the one place
 * the framework writes it by itself.
 *
 * The field list is configurable through `LOG_REDACT_FIELDS`. The same list
 * masks query parameters in logged URLs and keys in structured log objects.
 */

/** Fields redacted when `LOG_REDACT_FIELDS` is not overridden. */
export const DEFAULT_REDACT_FIELDS: readonly string[] = [
  'beneficiaryRef',
  'beneficiaryAddress',
  'patientName',
  'patientEmail',
  'patientPhone',
];

/**
 * The same reference as a path segment: `GET /beneficiaries/<ref>/history`
 * (#435) puts it in the URL just as surely as the query parameter does, and
 * the log serializer writes the whole URL. Only a 64-hex segment is masked —
 * a Stellar address in that position is a public account the log may name,
 * and masking it would hide exactly the funded-activity lookups support
 * needs to see.
 */
const BENEFICIARY_REF_PATH = /(\/beneficiaries\/)[0-9a-f]{64}(?=\/|$)/gi;

/** A marker with no patient data in it, shaped so readers know it was masked. */
export const REDACTED_URL_VALUE = '%5Bredacted%5D';

/** The replacement pino writes into a structured log field. */
export const REDACTED_CENSOR = '[redacted]';

/** A valid field name: plain identifier segments separated by dots. */
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

/**
 * Parses a comma-separated `LOG_REDACT_FIELDS` value, dropping blanks and
 * duplicates while keeping the configured order.
 */
export function parseRedactFields(raw: string | undefined): string[] {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const entry of (raw ?? '').split(',')) {
    const field = entry.trim();
    if (field === '' || seen.has(field)) continue;
    seen.add(field);
    fields.push(field);
  }
  return fields;
}

/**
 * Escapes a field name for use in a regexp literal. Field names come from
 * configuration, not callers, but a stray `.` must still mean a literal dot.
 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Replaces the value of every configured query parameter with `%5Bredacted%5D`,
 * leaving the parameter name (so log readers still see the filter was used),
 * every other parameter, and the path untouched. Matching is case-insensitive
 * and only matches a real parameter introduced by `?` or `&`.
 */
export function redactUrl(url: string, fields: readonly string[]): string {
  // A beneficiary pseudonym in the path is masked whatever the configured
  // fields are: it is patient data, not an opt-in filter.
  let out = url.replace(BENEFICIARY_REF_PATH, `$1${REDACTED_URL_VALUE}`);
  if (fields.length === 0) return out;
  for (const field of fields) {
    if (field.includes('.')) continue;
    const pattern = new RegExp(`([?&]${escapeRegExp(field)}=)[^&#]*`, 'gi');
    out = out.replace(pattern, (match, prefix: string) => {
      const value = match.slice(prefix.length);
      return value === '' ? match : prefix + REDACTED_URL_VALUE;
    });
  }
  return out;
}

/**
 * Replace every `beneficiaryRef` query value with `%5Bredacted%5D`. Kept for
 * callers that predate the configurable field list.
 */
export function redactBeneficiaryRef(url: string): string {
  return redactUrl(url, ['beneficiaryRef']);
}

/**
 * Paths handed to pino's `redact` option for the configured fields.
 *
 * Each field is registered at the top level and under wildcard parents, so a
 * value is masked whether it is logged directly, nested in an object, or in
 * an array of objects.
 */
export function redactionPaths(fields: readonly string[]): string[] {
  const paths: string[] = [];
  for (const field of fields) {
    if (!FIELD_PATTERN.test(field)) continue;
    paths.push(field);
    for (const prefix of ['*.', '*.*.', '*.*.*.']) paths.push(prefix + field);
  }
  return [...new Set(paths)];
}

/** Pino options that redact the configured structured log fields. */
export function logRedactionOptions(fields: readonly string[]): {
  redact: { paths: string[]; censor: string };
} {
  return {
    redact: {
      paths: redactionPaths(fields),
      censor: REDACTED_CENSOR,
    },
  };
}

type Redactable =
  Record<string, unknown> | unknown[] | string | number | boolean | null | undefined;

/**
 * Deep-copies a structured log value, masking every matching key and any
 * configured query parameter inside string values. Useful for loggers other
 * than pino and for tests; pino's own `redact` option handles the hot path.
 */
export function redactLogObject<T>(value: T, fields: readonly string[]): T {
  if (fields.length === 0) return value;
  const lowered = new Set(fields.map((f) => f.toLowerCase()));
  const visit = (input: Redactable): unknown => {
    if (typeof input === 'string') return redactUrl(input, fields);
    if (input === null || typeof input !== 'object') return input;
    if (Array.isArray(input)) return input.map((item) => visit(item as Redactable));
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(input)) {
      if (lowered.has(key.toLowerCase())) {
        out[key] = REDACTED_CENSOR;
      } else {
        out[key] = visit(entry as Redactable);
      }
    }
    return out;
  };
  return visit(value as Redactable) as T;
}

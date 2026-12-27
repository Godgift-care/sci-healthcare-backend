/**
 * URL-path API versioning (#431).
 *
 * `/v1` was the first versioned namespace, with the unversioned paths kept as
 * deprecated aliases so integrators deployed before versioning did not break.
 * `/v2` is now also served: the same handlers are mounted under `/v2`, `/v1`
 * and the legacy alias, so a client can move at its own pace.
 *
 * The compatibility promise (`docs/api-policy.md`) is what makes this safe to
 * do as a mount rather than a fork: `/v1` is frozen, so nothing may be
 * removed, renamed or re-typed on it — a breaking change lands in `/v2` only,
 * and `/v2` may carry additive fields `/v1` does not. Until a change actually
 * needs that freedom the two namespaces answer identically, which is the
 * point: moving a client from `/v1` to `/v2` is a prefix change, not a
 * rewrite, and moving back is always safe.
 *
 * An unsupported version (`/v3/...`) is not a route and must not look like
 * one: the app's not-found handler answers it with the versions that do
 * exist instead of a bare `route_not_found`.
 */

/** Major versions this build serves, oldest first. */
export const SUPPORTED_API_VERSIONS = [1, 2] as const;

export type ApiVersion = (typeof SUPPORTED_API_VERSIONS)[number];

/** The newest namespace; new integrations should start here. */
export const LATEST_API_VERSION: ApiVersion = 2;

/** `/v1`, `/v2` — the mount prefix for one version. */
export function versionPrefix(version: ApiVersion): string {
  return `/v${version}`;
}

const VERSION_PREFIX = /^\/v(\d+)(?=\/|$)/;

/**
 * The major version a URL or route pattern is mounted under, or null for the
 * unversioned legacy alias (`/vouchers`, `/health`, ...).
 */
export function apiVersionFromPath(path: string): number | null {
  const match = VERSION_PREFIX.exec(path);
  return match ? Number(match[1]) : null;
}

/** Whether this build serves the version a URL asks for. */
export function isSupportedApiVersion(path: string): boolean {
  const version = apiVersionFromPath(path);
  return version !== null && (SUPPORTED_API_VERSIONS as readonly number[]).includes(version);
}

/**
 * The path with its version prefix removed (`/v2/vouchers` → `/vouchers`),
 * for tables keyed by the bare route pattern — cacheable routes, OpenAPI
 * documentation — where `/v1`, `/v2` and the legacy alias are one route.
 * A path with no supported prefix is returned unchanged, so `/v3/x` does not
 * collapse onto the `/x` route it never was.
 */
export function stripVersionPrefix(path: string): string {
  const version = apiVersionFromPath(path);
  if (version === null || !(SUPPORTED_API_VERSIONS as readonly number[]).includes(version)) {
    return path;
  }
  const rest = path.slice(`/v${version}`.length);
  return rest === '' ? '/' : rest;
}

/** The same path under `version`, for successor links and hints. */
export function versionedPath(path: string, version: ApiVersion = LATEST_API_VERSION): string {
  const clean = stripVersionPrefix(path.replace(/[\r\n]/g, ''));
  return `${versionPrefix(version)}${clean.startsWith('/') ? clean : `/${clean}`}`;
}

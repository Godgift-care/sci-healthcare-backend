import { Prisma, PrismaClient } from '@prisma/client';

import { env } from './env.js';
import { amountKey } from './lib/amounts.js';
import { observeDatabaseQuery } from './lib/database-query-metrics.js';

type VoucherData = { amount?: unknown; amountKey?: unknown };

/**
 * Keeps `Voucher.amountKey` in step with `amount` (#96): any write through
 * this client that sets an amount also sets its sortable key, so no call site
 * can forget it and leave a row sorting as zero.
 */
function withAmountKey<T>(data: T): T {
  if (Array.isArray(data)) return data.map(withAmountKey) as T;
  const row = data as VoucherData | undefined;
  if (row && typeof row.amount === 'string') {
    return { ...row, amountKey: amountKey(row.amount) } as T;
  }
  return data;
}

/**
 * On Postgres the amount columns are NUMERIC(39,0) and Prisma returns them as
 * `Decimal`; SQLite keeps them as strings (#273). The API, the indexer and the
 * reconcile job all work in decimal strings, so every Decimal read from a
 * model is turned back into one here, at the single boundary every query goes
 * through. `toFixed(0)` is exact: `toString()` would switch to exponent
 * notation above 1e21.
 */
export function decimalsToStrings<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Prisma.Decimal.isDecimal(value)) return (value as Prisma.Decimal).toFixed(0) as T;
  if (value instanceof Date) return value;
  if (Array.isArray(value)) return value.map(decimalsToStrings) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) out[k] = decimalsToStrings(v);
  return out as T;
}

const decimalColumns = /^postgres(ql)?:\/\//i.test(env.DATABASE_URL);

/**
 * Counts top-level Prisma operations in tests, so a route test can assert that
 * a page costs a fixed number of queries instead of one per row (#167).
 *
 * The increment is skipped outside `NODE_ENV=test`, so production pays
 * nothing for it; nested `include`s are resolved by one logical operation, so
 * this counts what the routes ask for — which is what an N+1 bug inflates.
 */
export const queryStats = { queries: 0 };

const testInstrumentation = env.NODE_ENV === 'test';

/**
 * Decides whether one Prisma operation fails, for chaos tests (#484).
 *
 * Called with the model and operation about to run; returning an error makes
 * that operation reject with it before it reaches the database, exactly as a
 * dropped connection or an exhausted pool would. Returning null lets it run.
 */
export type DatabaseFaultInjector = (model: string | undefined, operation: string) => Error | null;

let faultInjector: DatabaseFaultInjector | null = null;

/**
 * Installs (or, with null, removes) a database fault injector.
 *
 * Test-only by construction: outside `NODE_ENV=test` this throws rather than
 * let a stray import make production queries fail, and the check in the query
 * extension below is skipped entirely, so production pays one boolean test.
 */
export function injectDatabaseFaults(injector: DatabaseFaultInjector | null): void {
  if (!testInstrumentation) {
    throw new Error('injectDatabaseFaults is only available under NODE_ENV=test');
  }
  faultInjector = injector;
}

export type DatabaseUrlOptions = {
  poolSize?: number | undefined;
  statementTimeoutMs?: number | undefined;
  /**
   * Enable PgBouncer transaction-mode compatibility (`pgbouncer=true`), which
   * disables prepared statements so pooled connections can be reused safely
   * across clients (#491). Opt-in: only set it when the URL points at a
   * transaction pooler, because losing prepared statements raises read latency
   * on a direct Postgres connection.
   */
  pgbouncer?: boolean | undefined;
};

/**
 * Applies connection pool size, statement timeout and PgBouncer transaction-mode
 * parameters to a Postgres database URL. Ignored on non-Postgres URLs (e.g.
 * SQLite file URLs).
 *
 * Production runs behind PgBouncer in transaction mode, where a connection is
 * returned to the pool after each transaction. Prisma's prepared statements
 * are tied to a session, so a deployment behind that pooler needs
 * `pgbouncer=true`. It is opt-in (`pgbouncer: true` here or `?pgbouncer=true`
 * in DATABASE_URL): forcing it on a direct connection disables prepared
 * statements for no benefit and raises read latency.
 */
export function buildDatabaseUrl(rawUrl: string, options?: DatabaseUrlOptions): string {
  if (!/^postgres(ql)?:\/\//i.test(rawUrl)) {
    return rawUrl;
  }
  try {
    const url = new URL(rawUrl);
    if (options?.pgbouncer === true) {
      url.searchParams.set('pgbouncer', 'true');
    } else if (options?.pgbouncer === false) {
      url.searchParams.delete('pgbouncer');
    }
    if (options?.poolSize !== undefined) {
      url.searchParams.set('connection_limit', String(options.poolSize));
    }
    if (options?.statementTimeoutMs !== undefined) {
      url.searchParams.set('statement_timeout', String(options.statementTimeoutMs));
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}

export const configuredDatabaseUrl = buildDatabaseUrl(env.DATABASE_URL, {
  poolSize: env.DATABASE_POOL_SIZE,
  statementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
});

/**
 * Route classes whose Postgres statement timeout differs (#409).
 *
 * A slow list or stats query is cancelled inside its class budget rather than
 * holding a connection an export needs.
 */
export type RouteClass = 'default' | 'list' | 'stats' | 'export';

export const ROUTE_CLASSES: readonly RouteClass[] = ['default', 'list', 'stats', 'export'];

/** Longest budget when `DATABASE_STATEMENT_TIMEOUT_MS` is unset. */
export const DEFAULT_STATEMENT_TIMEOUT_MS = 10_000;

/** Resolves the statement timeout for one route class. */
export function statementTimeoutMsForRouteClass(
  routeClass: RouteClass,
  config: {
    DATABASE_STATEMENT_TIMEOUT_MS?: number | undefined;
    DATABASE_STATEMENT_TIMEOUT_LIST_MS?: number | undefined;
    DATABASE_STATEMENT_TIMEOUT_STATS_MS?: number | undefined;
    DATABASE_STATEMENT_TIMEOUT_EXPORT_MS?: number | undefined;
  } = env,
): number {
  if (routeClass === 'list') return config.DATABASE_STATEMENT_TIMEOUT_LIST_MS ?? 3_000;
  if (routeClass === 'stats') return config.DATABASE_STATEMENT_TIMEOUT_STATS_MS ?? 5_000;
  if (routeClass === 'export') return config.DATABASE_STATEMENT_TIMEOUT_EXPORT_MS ?? 60_000;
  return config.DATABASE_STATEMENT_TIMEOUT_MS ?? DEFAULT_STATEMENT_TIMEOUT_MS;
}

/** The Postgres URL for one route class; SQLite URLs are returned untouched. */
export function databaseUrlForRouteClass(
  routeClass: RouteClass,
  rawUrl: string = env.DATABASE_URL,
  options: DatabaseUrlOptions = {},
): string {
  return buildDatabaseUrl(rawUrl, {
    poolSize: options.poolSize ?? env.DATABASE_POOL_SIZE,
    statementTimeoutMs: options.statementTimeoutMs ?? statementTimeoutMsForRouteClass(routeClass),
  });
}

/** Removes the version prefix and query string before matching a route. */
function normaliseRoutePath(path: string): string {
  const bare = path.split('?')[0]!.split('#')[0]!;
  return bare === '/v1' ? '/' : bare.replace(/^\/v1(?=\/)/, '');
}

/**
 * Classifies a request path into its statement-timeout class (#409).
 *
 * Exports get the long budget, aggregate statistics a middle one, and list /
 * detail read routes the tightest. Probes, live streams and webhook history
 * stay on the default class.
 */
export function routeClassForPath(path: string): RouteClass {
  const route = normaliseRoutePath(path);
  if (
    route === '/vouchers.csv' ||
    route.startsWith('/vouchers.csv/') ||
    route === '/receipts.csv' ||
    route.startsWith('/receipts.csv/')
  ) {
    return 'export';
  }
  if (route === '/stats' || route.startsWith('/stats/')) return 'stats';
  if (
    route === '/vouchers' ||
    route.startsWith('/vouchers/') ||
    route === '/receipts' ||
    route.startsWith('/receipts/') ||
    route === '/providers' ||
    route.startsWith('/providers/') ||
    route === '/services' ||
    route.startsWith('/services/') ||
    route === '/transactions' ||
    route.startsWith('/transactions/') ||
    route === '/feed' ||
    route.startsWith('/feed/') ||
    route === '/governance' ||
    route.startsWith('/governance/') ||
    route === '/attesters' ||
    route.startsWith('/attesters/') ||
    route === '/sponsors' ||
    route.startsWith('/sponsors/')
  ) {
    return 'list';
  }
  return 'default';
}

/**
 * Query events are emitted to listeners only under `NODE_ENV=test`.
 *
 * A route test that has to prove which columns the SQL named (issue #321)
 * cannot do that from the Prisma call arguments alone: the emitted statement
 * is the thing the acceptance criterion is about. Production never pays for
 * events nothing subscribes to.
 */
const testQueryEvents: { emit: 'event'; level: 'query' }[] = testInstrumentation
  ? [{ emit: 'event', level: 'query' }]
  : [];

/**
 * Subscribe to every statement this client runs; returns the unsubscribe.
 *
 * Listeners are dispatched here rather than through `$on` per caller, because
 * Prisma's extended client has no `$on` and the base client has no `$off`, so
 * a caller could register but never leave. Test-only in practice:
 * `testQueryEvents` is what makes the engine emit at all and it is off
 * outside `NODE_ENV=test`. Nothing under `src/` listens — the sparse-fieldset
 * test (#321) reads the generated SQL through this.
 */
const queryListeners = new Set<(sql: string) => void>();

/**
 * Creates a client with the same extensions as the default one, pointed at
 * `databaseUrl`. Multi-network indexing uses one of these per isolated schema
 * (#441) so handlers still get `amountKey` and Decimal normalisation.
 */
/**
 * Every underlying (unextended) client built here, so disconnect() can close
 * each one: an extended client does not expose $disconnect.
 */
const allBases = new Set<PrismaClient>();

export function createPrismaClient(databaseUrl: string = configuredDatabaseUrl): PrismaClient {
  const client = new PrismaClient({
    datasources: {
      db: {
        url: databaseUrl,
      },
    },
    log: [
      ...(env.LOG_LEVEL === 'debug'
        ? (['query', 'warn', 'error'] as const)
        : (['warn', 'error'] as const)),
      ...testQueryEvents,
    ],
  });

  allBases.add(client);

  if (testInstrumentation) {
    client.$on('query', (event) => {
      for (const listener of queryListeners) listener(event.query);
    });
  }

  return client.$extends({
    query: {
      $allModels: {
        $allOperations: async ({ model, operation, query, args }) => {
          // Audit entries are append-only (#385): reject mutations at the
          // application boundary as well as the Postgres trigger.
          if (
            model === 'AuditLog' &&
            (operation === 'update' ||
              operation === 'updateMany' ||
              operation === 'delete' ||
              operation === 'deleteMany' ||
              operation === 'upsert')
          ) {
            throw new Error(`AuditLog is append-only: ${operation} is not allowed`);
          }
          if (testInstrumentation) {
            queryStats.queries += 1;
            const fault = faultInjector?.(model, operation);
            if (fault) throw fault;
          }
          return observeDatabaseQuery(
            model,
            operation,
            async () => {
              const result = await query(args);
              return decimalColumns ? decimalsToStrings(result) : result;
            },
            env.DATABASE_SLOW_QUERY_MS,
          );
        },
      },
      voucher: {
        create: ({ args, query }) => query({ ...args, data: withAmountKey(args.data) }),
        createMany: ({ args, query }) => query({ ...args, data: withAmountKey(args.data) }),
        update: ({ args, query }) => query({ ...args, data: withAmountKey(args.data) }),
        updateMany: ({ args, query }) => query({ ...args, data: withAmountKey(args.data) }),
        upsert: ({ args, query }) =>
          query({
            ...args,
            create: withAmountKey(args.create),
            update: withAmountKey(args.update),
          }),
      },
    },
  }) as unknown as PrismaClient;
}

export const prisma = createPrismaClient();

/** One client per route class, built on first use and reused after that. */
const classClients = new Map<RouteClass, PrismaClient>();

/**
 * The client whose statement timeout matches `routeClass`. Only Postgres
 * honours the per-class timeout, so elsewhere every class shares the default
 * client rather than opening pools that would behave identically.
 */
export function getPrismaForRouteClass(routeClass: RouteClass): PrismaClient {
  const existing = classClients.get(routeClass);
  if (existing) return existing;
  const client = decimalColumns ? createPrismaClient(databaseUrlForRouteClass(routeClass)) : prisma;
  classClients.set(routeClass, client);
  return client;
}

/** Purpose-built clients used by the route modules. */
export const listPrisma = getPrismaForRouteClass('list');
export const statsPrisma = getPrismaForRouteClass('stats');
export const exportPrisma = getPrismaForRouteClass('export');

export function onQuery(listener: (sql: string) => void): () => void {
  queryListeners.add(listener);
  return () => queryListeners.delete(listener);
}

export async function disconnect(): Promise<void> {
  await Promise.all([...allBases].map((base) => base.$disconnect()));
}

export type DatabaseConnector = {
  $connect: () => Promise<void>;
};

/**
 * Wait for the initial database connection to become available.
 *
 * Startup outages are bounded instead of causing a tight restart loop. The
 * delay grows exponentially to 5 seconds, and the total attempt window never
 * exceeds the configured deadline.
 */
export async function waitForDatabase(
  connector: DatabaseConnector = prisma,
  timeoutMs: number = env.DATABASE_CONNECT_TIMEOUT_MS,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<void> {
  const startedAt = Date.now();
  let delayMs = 1000;
  let lastError: unknown;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      await connector.$connect();
      return;
    } catch (err) {
      lastError = err;
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) break;
      const waitMs = Math.min(delayMs, remainingMs);
      await sleep(waitMs);
      delayMs = Math.min(5000, delayMs * 2);
    }
  }

  // Say why: "can't reach the server", "authentication failed" and "database
  // does not exist" need different fixes, and without the cause a hosted
  // deploy only logs that the check failed. Only a fixed explanation chosen
  // by Prisma's error code is reported, never the raw error text, which can
  // carry parts of DATABASE_URL.
  throw new DatabaseUnavailableError(timeoutMs, connectFailureReason(lastError));
}

/** Prisma connection error codes and what each means for DATABASE_URL. */
const CONNECT_FAILURE_REASONS: Readonly<Record<string, string>> = {
  P1000: 'authentication failed; check the user and password in DATABASE_URL',
  P1001:
    "can't reach the database server; check the host and port in DATABASE_URL and that the database is running",
  P1002: 'the database server did not answer in time',
  P1003: 'the database named in DATABASE_URL does not exist',
  P1010: 'the database user was denied access',
  P1011: 'the TLS connection to the database failed',
  P1017: 'the database server closed the connection',
};

/** A fixed, credential-free explanation of a failed `$connect`. */
export function connectFailureReason(err: unknown): string {
  if (err === undefined) return 'no connection attempt completed';
  const code: unknown =
    typeof err === 'object' && err !== null ? Reflect.get(err, 'errorCode') : undefined;
  for (const [known, reason] of Object.entries(CONNECT_FAILURE_REASONS)) {
    if (code === known) return `${known}: ${reason}`;
  }
  return 'unrecognised connection error';
}

/** Thrown by `waitForDatabase` when the deadline passes. */
export class DatabaseUnavailableError extends Error {
  constructor(
    timeoutMs: number,
    /** Fixed text from `connectFailureReason`; safe to log. */
    readonly reason: string,
  ) {
    super(`Database did not become reachable within ${timeoutMs}ms: ${reason}`);
    this.name = 'DatabaseUnavailableError';
  }
}

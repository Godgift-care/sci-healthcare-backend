import { AsyncLocalStorage } from 'node:async_hooks';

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

function baseClient(url: string): PrismaClient {
  const base = new PrismaClient({
    datasources: { db: { url } },
    log: [
      ...(env.LOG_LEVEL === 'debug'
        ? (['query', 'warn', 'error'] as const)
        : (['warn', 'error'] as const)),
      ...testQueryEvents,
    ],
  });
  if (testInstrumentation) {
    base.$on('query', (event) => {
      for (const listener of queryListeners) listener(event.query);
    });
  }
  return base;
}

function extendedClient(base: PrismaClient): PrismaClient {
  return base.$extends({
    query: {
      $allModels: {
        $allOperations: async ({ model, operation, query, args }) => {
          if (testInstrumentation) queryStats.queries += 1;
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

const defaultBase = baseClient(configuredDatabaseUrl);
const defaultPrisma = extendedClient(defaultBase);
const allBases = new Set<PrismaClient>([defaultBase]);

const classClients = new Map<RouteClass, PrismaClient>([['default', defaultPrisma]]);

/**
 * Returns the Prisma client configured for one route class (#409).
 *
 * SQLite ignores URL timeout parameters, so it keeps the single default
 * client and the insert path unchanged. On Postgres each class gets a lazy
 * client with its own `statement_timeout` and connection pool.
 */
export function getPrismaForRouteClass(routeClass: RouteClass): PrismaClient {
  const existing = classClients.get(routeClass);
  if (existing) return existing;
  if (!decimalColumns) {
    classClients.set(routeClass, defaultPrisma);
    return defaultPrisma;
  }
  const base = baseClient(databaseUrlForRouteClass(routeClass));
  allBases.add(base);
  const client = extendedClient(base);
  classClients.set(routeClass, client);
  return client;
}

/** Purpose-built clients used by the route modules. */
export const listPrisma = getPrismaForRouteClass('list');
export const statsPrisma = getPrismaForRouteClass('stats');
export const exportPrisma = getPrismaForRouteClass('export');

/**
 * Per-request context so existing `prisma` call sites route by class without
 * threading a client through every helper. Outside a request (indexer scripts,
 * tests) the default client is used.
 */
const routeClassStorage = new AsyncLocalStorage<RouteClass>();

export function runWithRouteClass<T>(routeClass: RouteClass, fn: () => T): T {
  return routeClassStorage.run(routeClass, fn);
}

export function currentRouteClass(): RouteClass {
  return routeClassStorage.getStore() ?? 'default';
}

/**
 * The default Prisma client unless a route class context is active.
 *
 * Direct model access (`prisma.voucher.findMany`) resolves against the active
 * client, so code shared by several routes automatically gets the right
 * statement timeout once it runs under `runWithRouteClass`.
 */
export const prisma = new Proxy(defaultPrisma, {
  get(_target, property): unknown {
    const active =
      currentRouteClass() === 'default'
        ? defaultPrisma
        : getPrismaForRouteClass(currentRouteClass());
    const value: unknown = Reflect.get(active, property);
    return typeof value === 'function' ? value.bind(active) : value;
  },
});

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

  while (Date.now() - startedAt < timeoutMs) {
    try {
      await connector.$connect();
      return;
    } catch {
      const remainingMs = timeoutMs - (Date.now() - startedAt);
      if (remainingMs <= 0) break;
      const waitMs = Math.min(delayMs, remainingMs);
      await sleep(waitMs);
      delayMs = Math.min(5000, delayMs * 2);
    }
  }

  throw new Error(`Database did not become reachable within ${timeoutMs}ms`);
}

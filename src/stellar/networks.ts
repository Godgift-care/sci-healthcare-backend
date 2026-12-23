import { z } from 'zod';

import type { DeploymentEntry } from '../env.js';

/** Passphrase for each supported Stellar network. */
export const NETWORK_PASSPHRASES: Record<string, string> = {
  testnet: 'Test SDF Network ; September 2015',
  public: 'Public Global Stellar Network ; September 2015',
  futurenet: 'Test SDF Future Network ; October 2022',
};

export type NetworkIndexerConfig = {
  /** Unique label used in logs and metric labels. */
  name: string;
  network: 'testnet' | 'public' | 'futurenet';
  /** Isolated database schema (Postgres) or database suffix (SQLite). */
  schema: string;
  networkPassphrase: string;
  rpcUrls: readonly string[];
  databaseUrl: string;
  registryContractId: string;
  voucherContractId: string;
  receiptContractId: string;
  usdcContractId?: string;
  faucetContractId?: string;
  sponsorContractId?: string;
  deployments: DeploymentEntry[];
  startLedger: number;
  pollMs: number;
};

export type NetworkParseDefaults = {
  databaseUrl: string;
  pollMs?: number;
  startLedger?: number;
};

const deploymentSchema = z.array(
  z.object({
    type: z.enum(['registry', 'voucher', 'receipt']),
    contractId: z.string().length(56),
    fromLedger: z.number().int().nonnegative(),
    toLedger: z.number().int().nonnegative().optional(),
  }),
);

const networkEntrySchema = z
  .object({
    name: z
      .string()
      .regex(/^[a-z][a-z0-9_-]*$/, 'name must start lowercase and use letters, digits, _ or -'),
    network: z.enum(['testnet', 'public', 'futurenet']),
    schema: z
      .string()
      .regex(/^[a-z_][a-z0-9_]*$/, 'schema must be a lowercase SQL identifier')
      .optional(),
    networkPassphrase: z.string().min(1).optional(),
    rpcUrl: z.string().optional(),
    rpcUrls: z.union([z.array(z.string()), z.string()]).optional(),
    databaseUrl: z.string().optional(),
    registryContractId: z.string().length(56),
    voucherContractId: z.string().length(56),
    receiptContractId: z.string().length(56),
    usdcContractId: z.string().length(56).optional(),
    faucetContractId: z.string().length(56).optional(),
    sponsorContractId: z.string().length(56).optional(),
    deployments: deploymentSchema.optional(),
    startLedger: z.number().int().nonnegative().optional(),
    pollMs: z.number().int().positive().optional(),
  })
  .strict();

/**
 * Builds the connection URL for one isolated network schema.
 *
 * PostgreSQL has real schemas, which Prisma selects with the `schema` query
 * parameter (`?schema=mainnet`). SQLite has no schemas, so isolation there is
 * a separate database file per schema (`dev.db` -> `dev.mainnet.db`); this
 * keeps local development and tests working without sharing one file.
 */
export function databaseUrlForSchema(baseUrl: string, schema: string): string {
  if (/^postgres(ql)?:\/\//i.test(baseUrl)) {
    const url = new URL(baseUrl);
    url.searchParams.set('schema', schema);
    return url.toString();
  }
  if (baseUrl.startsWith('file:')) {
    const [pathPart, query = ''] = baseUrl.slice('file:'.length).split('?', 2);
    if (!pathPart || pathPart === ':memory:') return baseUrl;
    const slash = pathPart.lastIndexOf('/');
    const dir = slash >= 0 ? pathPart.slice(0, slash + 1) : '';
    const file = slash >= 0 ? pathPart.slice(slash + 1) : pathPart;
    const dot = file.lastIndexOf('.');
    const derived =
      dot > 0 ? `${file.slice(0, dot)}.${schema}${file.slice(dot)}` : `${file}.${schema}`;
    return `file:${dir}${derived}${query ? `?${query}` : ''}`;
  }
  throw new Error(`INDEXER_NETWORKS schema isolation is not supported for URL: ${baseUrl}`);
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Parses `INDEXER_NETWORKS`, the JSON array that indexes several Stellar
 * networks in parallel into isolated schemas (#441).
 *
 * Blank means single-network mode (the existing `STELLAR_NETWORK` env vars).
 * Invalid JSON or schema fails startup with the entry index named rather
 * than silently indexing the wrong chain or sharing a schema.
 */
export function parseIndexerNetworks(
  json: string,
  defaults: NetworkParseDefaults,
): NetworkIndexerConfig[] {
  const raw = json.trim();
  if (raw === '') return [];

  let document: unknown;
  try {
    document = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid INDEXER_NETWORKS JSON: ${(err as Error).message}\n` +
        'Expected an array like [{"name":"testnet","network":"testnet","schema":"testnet","rpcUrls":["https://..."],"registryContractId":"C...","voucherContractId":"C...","receiptContractId":"C..."}]',
    );
  }

  const parsed = z.array(networkEntrySchema).min(1).safeParse(document);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `  ${issue.path.join('.') || 'networks'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid INDEXER_NETWORKS JSON:\n${issues}`);
  }

  const names = new Set<string>();
  const schemas = new Set<string>();
  return parsed.data.map((entry, i) => {
    if (names.has(entry.name)) {
      throw new Error(`INDEXER_NETWORKS entry ${i}: duplicate name ${entry.name}`);
    }
    names.add(entry.name);

    const schema = entry.schema ?? entry.name.replace(/-/g, '_');
    if (schemas.has(schema)) {
      throw new Error(
        `INDEXER_NETWORKS entry ${i}: schema ${schema} is already used by another network`,
      );
    }
    schemas.add(schema);

    const rawUrls = Array.isArray(entry.rpcUrls)
      ? entry.rpcUrls
      : (entry.rpcUrls ?? '')
          .split(',')
          .map((value) => value.trim())
          .filter(Boolean);
    if (entry.rpcUrl !== undefined) rawUrls.unshift(entry.rpcUrl);
    const rpcUrls = [...new Set(rawUrls.map((value) => value.trim()).filter(Boolean))];
    if (rpcUrls.length === 0) {
      throw new Error(`INDEXER_NETWORKS entry ${i}: at least one rpcUrl or rpcUrls is required`);
    }
    for (const url of rpcUrls) {
      if (!isHttpUrl(url)) {
        throw new Error(`INDEXER_NETWORKS entry ${i}: invalid http(s) RPC URL ${url}`);
      }
    }

    const deployments: DeploymentEntry[] = [
      ...(entry.deployments ?? []).map((deployment) => ({
        type: deployment.type,
        contractId: deployment.contractId,
        fromLedger: deployment.fromLedger,
        ...(deployment.toLedger !== undefined ? { toLedger: deployment.toLedger } : {}),
      })),
      { type: 'registry', contractId: entry.registryContractId, fromLedger: 0 },
      { type: 'voucher', contractId: entry.voucherContractId, fromLedger: 0 },
      { type: 'receipt', contractId: entry.receiptContractId, fromLedger: 0 },
    ];

    return {
      name: entry.name,
      network: entry.network,
      schema,
      networkPassphrase:
        entry.networkPassphrase ?? NETWORK_PASSPHRASES[entry.network] ?? entry.network,
      rpcUrls,
      databaseUrl: entry.databaseUrl ?? databaseUrlForSchema(defaults.databaseUrl, schema),
      registryContractId: entry.registryContractId,
      voucherContractId: entry.voucherContractId,
      receiptContractId: entry.receiptContractId,
      ...(entry.usdcContractId !== undefined ? { usdcContractId: entry.usdcContractId } : {}),
      ...(entry.faucetContractId !== undefined ? { faucetContractId: entry.faucetContractId } : {}),
      ...(entry.sponsorContractId !== undefined
        ? { sponsorContractId: entry.sponsorContractId }
        : {}),
      deployments,
      startLedger: entry.startLedger ?? defaults.startLedger ?? 0,
      pollMs: entry.pollMs ?? defaults.pollMs ?? 5000,
    };
  });
}

/** Contract ids one network's indexer subscribes to. */
export function indexedContractsOf(config: NetworkIndexerConfig): string[] {
  return [
    ...new Set([
      config.registryContractId,
      config.voucherContractId,
      config.receiptContractId,
      ...(config.faucetContractId ? [config.faucetContractId] : []),
      ...(config.sponsorContractId ? [config.sponsorContractId] : []),
      ...config.deployments.map((deployment) => deployment.contractId),
    ]),
  ];
}

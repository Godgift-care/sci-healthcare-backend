/** Environment keys the runtime loader test mutates and restores. */
export const TEST_ENV_KEYS = [
  'DATABASE_URL',
  'STELLAR_NETWORK',
  'SOROBAN_RPC_URL',
  'SOROBAN_RPC_URLS',
  'DEPLOYMENTS',
  'FAUCET_CONTRACT_ID',
  'WEBHOOK_ENDPOINTS',
  'NETWORK_PASSPHRASE',
] as const;

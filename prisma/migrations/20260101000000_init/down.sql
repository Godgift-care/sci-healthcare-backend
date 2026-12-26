-- Roll back the initial schema in dependency order.
DROP TABLE IF EXISTS "Voucher";
DROP TABLE IF EXISTS "Receipt";
DROP TABLE IF EXISTS "Service";
DROP TABLE IF EXISTS "Provider";
DROP TABLE IF EXISTS "GovernanceEvent";
DROP TABLE IF EXISTS "ProviderStatusChange";
DROP TABLE IF EXISTS "ServicePriceChange";
DROP TABLE IF EXISTS "IndexerState";

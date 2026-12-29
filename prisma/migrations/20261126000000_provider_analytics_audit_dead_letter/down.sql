-- Reverse of 20261126000000_provider_analytics_audit_dead_letter.
-- Dropping a table drops its indexes with it.
DROP TABLE IF EXISTS "DeadLetterEvent";
DROP TABLE IF EXISTS "AdminAuditLog";
DROP TABLE IF EXISTS "ProviderRating";

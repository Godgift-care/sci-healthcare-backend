-- Reverse of 20261221000000_audit_log.
-- The append-only trigger goes with the table; the function is separate.
DROP TABLE IF EXISTS "AuditLog";
DROP FUNCTION IF EXISTS "audit_log_append_only"();

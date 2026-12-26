-- Reverse of 20261222000000_voucher_attester_and_sync_indexes.
--
-- The sync indexes were purely additive, so dropping them restores the
-- previous state. The attester index was widened rather than added, so the
-- single-column index it replaced is recreated before the wider one goes.
CREATE INDEX IF NOT EXISTS "Voucher_attestedBy_idx" ON "Voucher"("attestedBy");
DROP INDEX IF EXISTS "Voucher_attestedBy_createdAt_idx";
DROP INDEX IF EXISTS "Voucher_updatedAt_id_idx";
DROP INDEX IF EXISTS "Provider_updatedAt_address_idx";

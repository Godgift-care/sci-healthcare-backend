-- Restore the single-column indexes replaced by the composite list indexes.
DROP INDEX IF EXISTS "Voucher_funder_createdAt_idx";
DROP INDEX IF EXISTS "Voucher_funder_expiresAt_idx";
DROP INDEX IF EXISTS "Voucher_providerAddress_createdAt_idx";
DROP INDEX IF EXISTS "Voucher_providerAddress_expiresAt_idx";
DROP INDEX IF EXISTS "Voucher_beneficiaryRef_createdAt_idx";
DROP INDEX IF EXISTS "Voucher_status_createdAt_idx";
DROP INDEX IF EXISTS "Receipt_beneficiaryRef_settledAt_idx";
DROP INDEX IF EXISTS "Receipt_providerAddress_settledAt_idx";

CREATE INDEX "Voucher_funder_idx" ON "Voucher"("funder");
CREATE INDEX "Voucher_providerAddress_idx" ON "Voucher"("providerAddress");
CREATE INDEX "Voucher_beneficiaryRef_idx" ON "Voucher"("beneficiaryRef");
CREATE INDEX "Voucher_status_idx" ON "Voucher"("status");
CREATE INDEX "Receipt_beneficiaryRef_idx" ON "Receipt"("beneficiaryRef");
CREATE INDEX "Receipt_providerAddress_idx" ON "Receipt"("providerAddress");

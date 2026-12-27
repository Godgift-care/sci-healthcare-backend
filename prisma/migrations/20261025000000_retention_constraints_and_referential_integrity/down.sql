DROP INDEX IF EXISTS "FailedEvent_resolvedAt_idx";
ALTER TABLE "FailedEvent" DROP COLUMN IF EXISTS "resolvedAt";

ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_status_check";
ALTER TABLE "Provider" DROP CONSTRAINT IF EXISTS "provider_status_check";
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_amount_non_negative";
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_settled_net_check";
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_settled_fee_check";
ALTER TABLE "Receipt" DROP CONSTRAINT IF EXISTS "receipt_amount_non_negative";
ALTER TABLE "Service" DROP CONSTRAINT IF EXISTS "service_price_non_negative";

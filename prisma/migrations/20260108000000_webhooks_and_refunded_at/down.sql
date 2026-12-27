DROP TABLE IF EXISTS "WebhookDelivery";
DROP INDEX IF EXISTS "Voucher_createdAt_idx";
DROP INDEX IF EXISTS "Voucher_refundedAt_idx";
ALTER TABLE "Voucher" DROP COLUMN IF EXISTS "refundedAt";

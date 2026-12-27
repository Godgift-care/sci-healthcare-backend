-- Registry and service deliveries have no voucher or status; those rows cannot
-- exist in the previous schema, so remove them before restoring NOT NULL.
DELETE FROM "WebhookDelivery" WHERE "voucherId" IS NULL OR "status" IS NULL;
ALTER TABLE "WebhookDelivery" ALTER COLUMN "status" SET NOT NULL;
ALTER TABLE "WebhookDelivery" ALTER COLUMN "voucherId" SET NOT NULL;
ALTER TABLE "WebhookDelivery" DROP COLUMN IF EXISTS "provider";
ALTER TABLE "WebhookDelivery" DROP COLUMN IF EXISTS "serviceCode";

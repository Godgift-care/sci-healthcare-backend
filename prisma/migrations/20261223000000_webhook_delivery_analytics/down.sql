-- Reverse of 20261223000000_webhook_delivery_analytics.
DROP INDEX IF EXISTS "WebhookDelivery_createdAt_idx";
ALTER TABLE "WebhookDelivery" DROP COLUMN IF EXISTS "statusCode";
ALTER TABLE "WebhookDelivery" DROP COLUMN IF EXISTS "latencyMs";

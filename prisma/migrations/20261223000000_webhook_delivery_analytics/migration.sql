-- Webhook delivery analytics (#445): store the latency and HTTP status of the
-- most recent attempt so the API can report average latency, success rate and
-- failure reasons without scraping logs. Existing rows keep null values and
-- are still counted in totals.
ALTER TABLE "WebhookDelivery" ADD COLUMN "latencyMs" INTEGER;
ALTER TABLE "WebhookDelivery" ADD COLUMN "statusCode" INTEGER;

CREATE INDEX "WebhookDelivery_createdAt_idx" ON "WebhookDelivery"("createdAt");

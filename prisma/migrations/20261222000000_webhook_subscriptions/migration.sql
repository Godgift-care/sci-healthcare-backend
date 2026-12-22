-- Webhook subscription management endpoints (#488).
--
-- New table, so no existing rows are changed. `events` is a JSON array of
-- contract event names, or NULL for all events. `secret` is the per
-- subscription HMAC key, or NULL to use the deployment's WEBHOOK_SECRET(S).

CREATE TABLE "WebhookSubscription" (
  "id" TEXT NOT NULL,
  "url" TEXT NOT NULL,
  "secret" TEXT,
  "events" TEXT,
  "provider" TEXT,
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "WebhookSubscription_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "WebhookSubscription_url_key" ON "WebhookSubscription"("url");
CREATE INDEX "WebhookSubscription_active_idx" ON "WebhookSubscription"("active");

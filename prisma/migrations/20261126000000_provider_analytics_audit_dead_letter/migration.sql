-- Add the provider rating read model, admin audit log and dead-letter queue
-- (#434, #436, #439). Three new tables and no change to existing columns, so an
-- already-indexed database picks them up empty.

-- CreateTable
CREATE TABLE "ProviderRating" (
    "id" TEXT NOT NULL,
    "providerAddress" TEXT NOT NULL,
    "voucherId" TEXT,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "ratedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ProviderRating_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "AdminAuditLog" (
    "id" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "actor" TEXT,
    "target" TEXT,
    "details" TEXT NOT NULL,
    "ledger" INTEGER,
    "txHash" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminAuditLog_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "DeadLetterEvent" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "raw" TEXT NOT NULL,
    "error" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "firstSeen" TIMESTAMP(3) NOT NULL,
    "lastSeen" TIMESTAMP(3) NOT NULL,
    "deadLetteredAt" TIMESTAMP(3) NOT NULL,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "DeadLetterEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProviderRating_providerAddress_ratedAt_idx" ON "ProviderRating"("providerAddress", "ratedAt");

-- CreateIndex
CREATE INDEX "AdminAuditLog_occurredAt_id_idx" ON "AdminAuditLog"("occurredAt", "id");

-- CreateIndex
CREATE INDEX "AdminAuditLog_action_idx" ON "AdminAuditLog"("action");

-- CreateIndex
CREATE INDEX "DeadLetterEvent_ledger_idx" ON "DeadLetterEvent"("ledger");

-- CreateIndex
CREATE INDEX "DeadLetterEvent_resolvedAt_idx" ON "DeadLetterEvent"("resolvedAt");

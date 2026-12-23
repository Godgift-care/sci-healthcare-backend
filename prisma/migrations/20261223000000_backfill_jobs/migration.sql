-- feat(indexer): automatic gap detection and backfill (#442).
CREATE TABLE "BackfillJob" (
    "id" SERIAL NOT NULL,
    "fromLedger" INTEGER NOT NULL,
    "toLedger" INTEGER NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'retention_gap',
    "status" TEXT NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "completedAt" TIMESTAMP(3),

    CONSTRAINT "BackfillJob_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BackfillJob_status_fromLedger_idx" ON "BackfillJob"("status", "fromLedger");

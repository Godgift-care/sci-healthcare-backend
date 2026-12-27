-- feat(indexer): contract upgrade detection and schema migration trigger (#483).

-- CreateTable
CREATE TABLE "ContractUpgrade" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "contract" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "eventName" TEXT,
    "wasmHash" TEXT,
    "ledger" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "detectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "migratedAt" TIMESTAMP(3),
    "replayedEvents" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "ContractUpgrade_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "UnhandledEvent" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "raw" TEXT NOT NULL,
    "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "replayedAt" TIMESTAMP(3),

    CONSTRAINT "UnhandledEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractUpgrade_status_idx" ON "ContractUpgrade"("status");

-- CreateIndex
CREATE INDEX "ContractUpgrade_contractId_eventName_idx" ON "ContractUpgrade"("contractId", "eventName");

-- CreateIndex
CREATE INDEX "UnhandledEvent_contractId_name_replayedAt_idx" ON "UnhandledEvent"("contractId", "name", "replayedAt");

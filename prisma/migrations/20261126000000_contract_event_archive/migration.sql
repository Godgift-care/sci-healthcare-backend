-- feat(indexer): cold archive for expired ContractEvent rows (#457).
--
-- Column-for-column identical to ContractEvent, with the same two indexes, so
-- an archived row has exactly the shape the hot log had and no history is lost
-- when the hot log is trimmed. Rollback:
--
--   DROP TABLE "ContractEventArchive";

-- CreateTable
CREATE TABLE "ContractEventArchive" (
    "id" TEXT NOT NULL,
    "contractId" TEXT NOT NULL,
    "contract" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "ledger" INTEGER NOT NULL,
    "txHash" TEXT NOT NULL,
    "closedAt" TIMESTAMP(3) NOT NULL,
    "voucherId" TEXT,
    "data" TEXT NOT NULL,

    CONSTRAINT "ContractEventArchive_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractEventArchive_voucherId_ledger_idx" ON "ContractEventArchive"("voucherId", "ledger");

-- CreateIndex
CREATE INDEX "ContractEventArchive_txHash_idx" ON "ContractEventArchive"("txHash");

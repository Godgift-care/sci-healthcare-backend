-- CreateIndex
CREATE INDEX "Voucher_memo_idx" ON "Voucher"("memo");

-- Rollback
DROP INDEX IF EXISTS "Voucher_memo_idx";

-- AddField
ALTER TABLE "Service" ADD COLUMN "description" TEXT;

-- Rollback
-- If the column is empty, just drop it (SQLite doesn't support DROP COLUMN easily in all versions)
-- For PostgreSQL: ALTER TABLE "Service" DROP COLUMN "description";

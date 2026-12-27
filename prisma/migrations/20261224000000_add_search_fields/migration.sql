-- Full-text search (#486) reads two new free-text columns. Both are
-- nullable and additive: rows written before this migration simply have
-- none, and the indexer fills them going forward. Rollback:
--
--   DROP INDEX IF EXISTS "Voucher_memo_idx";
--   ALTER TABLE "Voucher" DROP COLUMN "memo";
--   ALTER TABLE "Service" DROP COLUMN "description";

-- The memo the voucher carries on chain.
ALTER TABLE "Voucher" ADD COLUMN "memo" TEXT;

-- Searching by memo filters on that column. The index has to come after the
-- column exists, or the migration stops with `column "memo" does not exist`
-- on any database that did not already have it.
CREATE INDEX "Voucher_memo_idx" ON "Voucher"("memo");

-- The clinic's own description of a service, searched beside its label.
ALTER TABLE "Service" ADD COLUMN "description" TEXT;

-- Reverse of 20261224000000_add_search_fields.
DROP INDEX IF EXISTS "Voucher_memo_idx";
ALTER TABLE "Service" DROP COLUMN IF EXISTS "description";
ALTER TABLE "Voucher" DROP COLUMN IF EXISTS "memo";

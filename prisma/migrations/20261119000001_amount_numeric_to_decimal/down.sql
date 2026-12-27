-- Convert the amount and price columns back to text, restoring the
-- non-negative text CHECK constraints from
-- 20261025000000_retention_constraints_and_referential_integrity.
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_amount_non_negative";
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_settled_net_check";
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "voucher_settled_fee_check";
ALTER TABLE "Receipt" DROP CONSTRAINT IF EXISTS "receipt_amount_non_negative";
ALTER TABLE "Service" DROP CONSTRAINT IF EXISTS "service_price_non_negative";

ALTER TABLE "Voucher" ALTER COLUMN "amount" SET DATA TYPE text USING "amount"::text;
ALTER TABLE "Voucher" ALTER COLUMN "settledNet" SET DATA TYPE text USING "settledNet"::text;
ALTER TABLE "Voucher" ALTER COLUMN "settledFee" SET DATA TYPE text USING "settledFee"::text;
ALTER TABLE "Receipt" ALTER COLUMN "amount" SET DATA TYPE text USING "amount"::text;
ALTER TABLE "FaucetDrip" ALTER COLUMN "amount" SET DATA TYPE text USING "amount"::text;
ALTER TABLE "Service" ALTER COLUMN "price" SET DATA TYPE text USING "price"::text;
ALTER TABLE "ServicePriceChange" ALTER COLUMN "price" SET DATA TYPE text USING "price"::text;

ALTER TABLE "Voucher" ADD CONSTRAINT "voucher_amount_non_negative" CHECK ("amount" ~ '^[0-9]+$');
ALTER TABLE "Voucher" ADD CONSTRAINT "voucher_settled_net_check" CHECK ("settledNet" IS NULL OR "settledNet" ~ '^[0-9]+$');
ALTER TABLE "Voucher" ADD CONSTRAINT "voucher_settled_fee_check" CHECK ("settledFee" IS NULL OR "settledFee" ~ '^[0-9]+$');
ALTER TABLE "Receipt" ADD CONSTRAINT "receipt_amount_non_negative" CHECK ("amount" ~ '^[0-9]+$');
ALTER TABLE "Service" ADD CONSTRAINT "service_price_non_negative" CHECK ("price" ~ '^[0-9]+$');

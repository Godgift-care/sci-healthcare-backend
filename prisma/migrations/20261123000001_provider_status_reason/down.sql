ALTER TABLE "ProviderStatusChange" DROP COLUMN IF EXISTS "reasonCode";
ALTER TABLE "Provider" DROP COLUMN IF EXISTS "statusReason";
ALTER TABLE "Provider" DROP CONSTRAINT IF EXISTS "provider_status_check";
-- The previous schema only allowed Pending, Active and Suspended. A Retired
-- row must be resolved before this rollback can succeed.
ALTER TABLE "Provider"
  ADD CONSTRAINT "provider_status_check"
  CHECK ("status" IN ('Pending', 'Active', 'Suspended'));

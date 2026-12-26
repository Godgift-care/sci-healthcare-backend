ALTER TABLE "Provider" DROP CONSTRAINT IF EXISTS "Provider_deploymentId_fkey";
ALTER TABLE "Voucher" DROP CONSTRAINT IF EXISTS "Voucher_deploymentId_fkey";
ALTER TABLE "Receipt" DROP CONSTRAINT IF EXISTS "Receipt_deploymentId_fkey";
DROP TABLE IF EXISTS "Deployment";
ALTER TABLE "Provider" DROP COLUMN IF EXISTS "deploymentId";
ALTER TABLE "Voucher" DROP COLUMN IF EXISTS "deploymentId";
ALTER TABLE "Receipt" DROP COLUMN IF EXISTS "deploymentId";

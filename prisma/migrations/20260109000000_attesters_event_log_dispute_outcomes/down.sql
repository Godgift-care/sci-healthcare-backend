DROP TABLE IF EXISTS "ContractEvent";
DROP TABLE IF EXISTS "Attester";
ALTER TABLE "Voucher"
  DROP COLUMN IF EXISTS "attestedBy",
  DROP COLUMN IF EXISTS "disputeOutcome",
  DROP COLUMN IF EXISTS "disputeResolvedAt",
  DROP COLUMN IF EXISTS "disputeResolvedBy";

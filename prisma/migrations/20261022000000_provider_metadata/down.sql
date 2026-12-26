ALTER TABLE "Provider"
  DROP COLUMN IF EXISTS "metadata",
  DROP COLUMN IF EXISTS "metadataFetchedAt",
  DROP COLUMN IF EXISTS "metadataUri";

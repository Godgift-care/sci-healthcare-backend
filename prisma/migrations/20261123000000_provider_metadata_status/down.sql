ALTER TABLE "Provider"
  DROP COLUMN IF EXISTS "metadataStatus",
  DROP COLUMN IF EXISTS "metadataError",
  DROP COLUMN IF EXISTS "metadataEtag";

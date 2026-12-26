-- GET /vouchers?attester=... (#232) is ordered by createdAt, so the attester
-- index gains createdAt as its second column. The single-column index is a
-- strict prefix of the new one and is dropped, as #58 did for the others.
DROP INDEX "Voucher_attestedBy_idx";
CREATE INDEX "Voucher_attestedBy_createdAt_idx" ON "Voucher"("attestedBy", "createdAt");

-- Incremental sync (#234): `updatedSince` is a range on updatedAt, and
-- `sort=updated` pages by (updatedAt, primary key). Additive only.
CREATE INDEX "Voucher_updatedAt_id_idx" ON "Voucher"("updatedAt", "id");
CREATE INDEX "Provider_updatedAt_address_idx" ON "Provider"("updatedAt", "address");

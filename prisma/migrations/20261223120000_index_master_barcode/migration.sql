-- Scanning a barcode looks through every size in the catalog without this.
CREATE INDEX "MasterCatalogVariantTemplate_barcode_idx" ON "MasterCatalogVariantTemplate"("barcode");

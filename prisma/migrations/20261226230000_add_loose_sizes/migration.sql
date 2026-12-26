-- Sizes weighed from one heap: 250 g and 500 g take their stock from the 1 kg size.
ALTER TABLE "ProductVariant" ADD COLUMN "stockVariantId" TEXT;
ALTER TABLE "ProductVariant" ADD COLUMN "stockFactor" DECIMAL;
CREATE INDEX "ProductVariant_stockVariantId_idx" ON "ProductVariant"("stockVariantId");

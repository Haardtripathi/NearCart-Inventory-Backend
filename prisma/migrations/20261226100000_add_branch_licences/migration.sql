-- Food licence and GST number: shown to customers on the shop page and the bill.
ALTER TABLE "Branch" ADD COLUMN "fssaiNumber" TEXT;
ALTER TABLE "Branch" ADD COLUMN "gstin" TEXT;

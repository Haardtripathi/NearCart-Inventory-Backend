ALTER TABLE "OrderChat" ADD COLUMN "assignmentKey" TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX "OrderChat_salesOrderId_kind_driverId_assignmentKey_key" ON "OrderChat"("salesOrderId", "kind", "driverId", "assignmentKey");
DROP INDEX "OrderChat_salesOrderId_kind_driverId_key";

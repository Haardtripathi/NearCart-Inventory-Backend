-- ============================================================================================
-- MUST BE HAND-APPLIED TO THE LIVE TURSO DATABASE. NOTHING APPLIES THIS AUTOMATICALLY.
-- (`prisma migrate` / `db push` do not work against this project's libsql:// URL.)
--
-- Delivery batching (2026-09-26): SalesOrder.checkoutGroupId/combinedDelivery/deliverySpeed/
-- deliveryTripId and the DeliveryTrip table. Purely additive — new columns with defaults and a
-- new table — so code already running against this database is unaffected. Apply BEFORE
-- deploying the backend that reads these columns. ALTER TABLE ADD COLUMN is not idempotent.
-- ============================================================================================

CREATE TABLE IF NOT EXISTS "DeliveryTrip" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "driverId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'ACTIVE',
    "stops" JSONB NOT NULL,
    "routeKm" REAL NOT NULL,
    "driverFare" DECIMAL NOT NULL,
    "completedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "DeliveryTrip_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "DeliveryTrip_driverId_status_idx" ON "DeliveryTrip"("driverId", "status");

ALTER TABLE "SalesOrder" ADD COLUMN "checkoutGroupId" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "combinedDelivery" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "SalesOrder" ADD COLUMN "deliverySpeed" TEXT NOT NULL DEFAULT 'STANDARD';
ALTER TABLE "SalesOrder" ADD COLUMN "deliveryTripId" TEXT REFERENCES "DeliveryTrip" ("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX IF NOT EXISTS "SalesOrder_checkoutGroupId_idx" ON "SalesOrder"("checkoutGroupId");
CREATE INDEX IF NOT EXISTS "SalesOrder_deliveryTripId_idx" ON "SalesOrder"("deliveryTripId");

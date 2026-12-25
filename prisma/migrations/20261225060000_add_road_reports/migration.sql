-- What drivers report on the road: at the door, running late, shop not ready, SOS, UPI.
ALTER TABLE "SalesOrder" ADD COLUMN "arrivedForDropAt" DATETIME;
ALTER TABLE "SalesOrder" ADD COLUMN "deliveredDistanceM" INTEGER;
ALTER TABLE "SalesOrder" ADD COLUMN "customerPaidBy" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "deliveryDelay" JSONB;
ALTER TABLE "SalesOrder" ADD COLUMN "pickupProblem" JSONB;
ALTER TABLE "SalesOrder" ADD COLUMN "lateAlertLevel" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Driver" ADD COLUMN "upiId" TEXT;
ALTER TABLE "Branch" ADD COLUMN "upiId" TEXT;

CREATE TABLE "DriverSosAlert" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "driverId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "latitude" REAL,
    "longitude" REAL,
    "orderNumbers" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" DATETIME,
    "resolvedById" TEXT,
    "note" TEXT,
    CONSTRAINT "DriverSosAlert_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "DriverSosAlert_resolvedAt_createdAt_idx" ON "DriverSosAlert"("resolvedAt", "createdAt");
CREATE INDEX "DriverSosAlert_driverId_createdAt_idx" ON "DriverSosAlert"("driverId", "createdAt");

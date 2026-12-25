-- The customer rates the driver after the delivery, and may ask never to get that driver again.
ALTER TABLE "SalesOrder" ADD COLUMN "driverRating" INTEGER;

CREATE TABLE "AvoidedDriver" (
    "customerKey" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY ("customerKey", "driverId"),
    CONSTRAINT "AvoidedDriver_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

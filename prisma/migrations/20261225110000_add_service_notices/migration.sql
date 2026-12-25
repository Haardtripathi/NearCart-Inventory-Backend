-- NearCart's own notices to customers, shops and drivers, with an optional stop on new orders in an area.
CREATE TABLE "ServiceNotice" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "title" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "audience" TEXT NOT NULL DEFAULT 'ALL',
    "pausesOrders" BOOLEAN NOT NULL DEFAULT false,
    "areaName" TEXT,
    "latitude" REAL,
    "longitude" REAL,
    "radiusKm" REAL,
    "endsAt" DATETIME NOT NULL,
    "endedEarlyAt" DATETIME,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "ServiceNotice_endsAt_idx" ON "ServiceNotice"("endsAt");

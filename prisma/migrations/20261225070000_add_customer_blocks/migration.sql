-- The customer's NearCart account on each order (a hash, no personal data), so a shop sees how
-- often they ordered and can stop taking their orders whatever name or phone they type.
ALTER TABLE "SalesOrder" ADD COLUMN "customerKey" TEXT;
CREATE INDEX "SalesOrder_organizationId_customerKey_idx" ON "SalesOrder"("organizationId", "customerKey");

CREATE TABLE "BlockedCustomer" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "customerKey" TEXT,
    "phone" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "reason" TEXT,
    "createdById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "BlockedCustomer_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "BlockedCustomer_organizationId_phone_key" ON "BlockedCustomer"("organizationId", "phone");
CREATE INDEX "BlockedCustomer_organizationId_customerKey_idx" ON "BlockedCustomer"("organizationId", "customerKey");

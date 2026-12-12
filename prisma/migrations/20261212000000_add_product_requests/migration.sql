CREATE TABLE "ProductRequest" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "shopId" TEXT NOT NULL,
    "shopName" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "photoBase64" TEXT NOT NULL,
    "photoMime" TEXT NOT NULL,
    "reply" TEXT,
    "repliedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductRequest_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "ProductRequest_customerId_shopId_requestKey_key" ON "ProductRequest"("customerId", "shopId", "requestKey");
CREATE INDEX "ProductRequest_customerId_createdAt_id_idx" ON "ProductRequest"("customerId", "createdAt", "id");
CREATE INDEX "ProductRequest_organizationId_branchId_createdAt_id_idx" ON "ProductRequest"("organizationId", "branchId", "createdAt", "id");
CREATE INDEX "ProductRequest_organizationId_createdAt_id_idx" ON "ProductRequest"("organizationId", "createdAt", "id");

-- Customer reports about an order, answered by the shop or NearCart.
CREATE TABLE "OrderCase" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "salesOrderId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "shopCanSee" BOOLEAN NOT NULL,
    "items" JSONB,
    "description" TEXT,
    "photos" JSONB,
    "shopAnswerBy" DATETIME,
    "shopRepliedAt" DATETIME,
    "paybackAmount" INTEGER,
    "decisionNote" TEXT,
    "decidedBy" TEXT,
    "decidedAt" DATETIME,
    "closedAt" DATETIME,
    "clientRequestId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderCase_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "OrderCaseEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "caseId" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "authorName" TEXT,
    "type" TEXT NOT NULL,
    "text" TEXT,
    "amount" INTEGER,
    "clientId" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderCaseEvent_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "OrderCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OrderCase_salesOrderId_clientRequestId_key" ON "OrderCase"("salesOrderId", "clientRequestId");
CREATE INDEX "OrderCase_organizationId_status_idx" ON "OrderCase"("organizationId", "status");
CREATE INDEX "OrderCase_status_shopAnswerBy_idx" ON "OrderCase"("status", "shopAnswerBy");
CREATE UNIQUE INDEX "OrderCaseEvent_caseId_side_clientId_key" ON "OrderCaseEvent"("caseId", "side", "clientId");

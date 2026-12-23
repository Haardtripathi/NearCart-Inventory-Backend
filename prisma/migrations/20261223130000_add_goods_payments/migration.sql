-- The driver pays the shop for the goods at pickup: payments, refunds, their history and weekly settling.
ALTER TABLE "SalesOrder" ADD COLUMN "driverCollectedAmount" DECIMAL;
ALTER TABLE "SalesOrder" ADD COLUMN "goodsPaymentMode" TEXT;
ALTER TABLE "Branch" ADD COLUMN "ownDriverPaysAtPickup" BOOLEAN NOT NULL DEFAULT true;
CREATE TABLE "GoodsPayment" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "salesOrderId" TEXT NOT NULL,
    "organizationId" TEXT NOT NULL,
    "branchId" TEXT NOT NULL,
    "driverId" TEXT NOT NULL,
    "assignmentKey" TEXT NOT NULL,
    "amount" DECIMAL NOT NULL,
    "method" TEXT,
    "status" TEXT NOT NULL,
    "paidAt" DATETIME,
    "batchId" TEXT,
    "batchAmount" DECIMAL,
    "batchOrders" INTEGER,
    "answeredAt" DATETIME,
    "answeredById" TEXT,
    "refundStatus" TEXT,
    "refundReason" TEXT,
    "refundDueAt" DATETIME,
    "refundGivenAt" DATETIME,
    "refundGivenById" TEXT,
    "refundAnsweredAt" DATETIME,
    "disputeReason" TEXT,
    "disputedAt" DATETIME,
    "resolution" TEXT,
    "resolutionNote" TEXT,
    "resolvedAt" DATETIME,
    "resolvedById" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    CONSTRAINT "GoodsPayment_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "GoodsPayment_branchId_fkey" FOREIGN KEY ("branchId") REFERENCES "Branch" ("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "GoodsPayment_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "GoodsPaymentEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "paymentId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "actorId" TEXT,
    "amount" DECIMAL NOT NULL,
    "note" TEXT,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "GoodsPaymentEvent_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "GoodsPayment" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE TABLE "DriverWeekSettlement" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "driverId" TEXT NOT NULL,
    "weekStart" TEXT NOT NULL,
    "amount" DECIMAL NOT NULL,
    "note" TEXT,
    "settledById" TEXT NOT NULL,
    "settledAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DriverWeekSettlement_driverId_fkey" FOREIGN KEY ("driverId") REFERENCES "Driver" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "GoodsPayment_organizationId_createdAt_idx" ON "GoodsPayment"("organizationId", "createdAt");
CREATE INDEX "GoodsPayment_driverId_status_idx" ON "GoodsPayment"("driverId", "status");
CREATE INDEX "GoodsPayment_batchId_idx" ON "GoodsPayment"("batchId");
CREATE INDEX "GoodsPayment_status_paidAt_idx" ON "GoodsPayment"("status", "paidAt");
CREATE INDEX "GoodsPayment_refundStatus_refundDueAt_idx" ON "GoodsPayment"("refundStatus", "refundDueAt");
CREATE INDEX "GoodsPayment_disputedAt_idx" ON "GoodsPayment"("disputedAt");
CREATE UNIQUE INDEX "GoodsPayment_salesOrderId_assignmentKey_key" ON "GoodsPayment"("salesOrderId", "assignmentKey");
CREATE INDEX "GoodsPaymentEvent_paymentId_createdAt_idx" ON "GoodsPaymentEvent"("paymentId", "createdAt");
CREATE UNIQUE INDEX "DriverWeekSettlement_driverId_weekStart_key" ON "DriverWeekSettlement"("driverId", "weekStart");

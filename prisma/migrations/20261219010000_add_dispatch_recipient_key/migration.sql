CREATE TABLE "SalesOrderDispatchRecipient" (
    "salesOrderId" TEXT NOT NULL PRIMARY KEY,
    "recipientKey" TEXT NOT NULL,
    CONSTRAINT "SalesOrderDispatchRecipient_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

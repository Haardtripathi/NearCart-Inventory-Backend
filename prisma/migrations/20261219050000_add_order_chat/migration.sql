-- Chat about an order between customer, shop and driver.
CREATE TABLE "OrderChat" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "salesOrderId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "driverId" TEXT NOT NULL DEFAULT '',
    "lastSeq" INTEGER NOT NULL DEFAULT 0,
    "customerReadSeq" INTEGER NOT NULL DEFAULT 0,
    "shopReadSeq" INTEGER NOT NULL DEFAULT 0,
    "driverReadSeq" INTEGER NOT NULL DEFAULT 0,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderChat_salesOrderId_fkey" FOREIGN KEY ("salesOrderId") REFERENCES "SalesOrder" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE TABLE "OrderChatMessage" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "chatId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "side" TEXT NOT NULL,
    "authorUserId" TEXT,
    "authorName" TEXT,
    "body" TEXT NOT NULL,
    "clientMessageId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderChatMessage_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "OrderChat" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OrderChat_salesOrderId_kind_driverId_key" ON "OrderChat"("salesOrderId", "kind", "driverId");
CREATE UNIQUE INDEX "OrderChatMessage_chatId_seq_key" ON "OrderChatMessage"("chatId", "seq");
CREATE UNIQUE INDEX "OrderChatMessage_chatId_side_clientMessageId_key" ON "OrderChatMessage"("chatId", "side", "clientMessageId");

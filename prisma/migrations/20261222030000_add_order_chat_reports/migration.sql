CREATE TABLE "OrderChatReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "messageId" TEXT NOT NULL,
    "reporterKey" TEXT NOT NULL,
    "side" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reviewedAt" DATETIME,
    "reviewedBy" TEXT,
    CONSTRAINT "OrderChatReport_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "OrderChatMessage" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "OrderChatReport_messageId_reporterKey_key" ON "OrderChatReport"("messageId", "reporterKey");
CREATE INDEX "OrderChatReport_reviewedAt_createdAt_id_idx" ON "OrderChatReport"("reviewedAt", "createdAt", "id");

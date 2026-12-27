CREATE TABLE "AdminAlert" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "data" JSONB,
    "readAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "AdminAlert_createdAt_idx" ON "AdminAlert"("createdAt");
CREATE INDEX "AdminAlert_readAt_idx" ON "AdminAlert"("readAt");
ALTER TABLE "Driver" ADD COLUMN "reviewNote" TEXT;
ALTER TABLE "Driver" ADD COLUMN "reviewAskedAt" DATETIME;
ALTER TABLE "Driver" ADD COLUMN "reviewAnsweredAt" DATETIME;

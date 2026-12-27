-- Problems and ideas sent from the apps. Only adds two tables, so it can run while the old code is live. Safe to run again.
CREATE TABLE IF NOT EXISTS "AppFeedback" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "reporterName" TEXT NOT NULL,
    "reporterPhone" TEXT,
    "organizationId" TEXT,
    "kind" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'NEW',
    "closedAt" DATETIME,
    "answer" TEXT,
    "answeredAt" DATETIME,
    "answerSeenAt" DATETIME,
    "privateNote" TEXT,
    "appVersion" TEXT,
    "device" TEXT,
    "screen" TEXT,
    "clientRequestId" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

CREATE TABLE IF NOT EXISTS "AppFeedbackPhoto" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "source" TEXT NOT NULL,
    "reporterId" TEXT NOT NULL,
    "feedbackId" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "photoUrl" TEXT NOT NULL,
    "discardedAt" DATETIME,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "AppFeedbackPhoto_feedbackId_fkey" FOREIGN KEY ("feedbackId") REFERENCES "AppFeedback" ("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "AppFeedback_source_reporterId_createdAt_idx" ON "AppFeedback"("source", "reporterId", "createdAt");
CREATE INDEX IF NOT EXISTS "AppFeedback_status_createdAt_idx" ON "AppFeedback"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "AppFeedback_createdAt_idx" ON "AppFeedback"("createdAt");
CREATE UNIQUE INDEX IF NOT EXISTS "AppFeedback_source_reporterId_clientRequestId_key" ON "AppFeedback"("source", "reporterId", "clientRequestId");
CREATE INDEX IF NOT EXISTS "AppFeedbackPhoto_feedbackId_position_idx" ON "AppFeedbackPhoto"("feedbackId", "position");
CREATE INDEX IF NOT EXISTS "AppFeedbackPhoto_source_reporterId_createdAt_idx" ON "AppFeedbackPhoto"("source", "reporterId", "createdAt");
CREATE INDEX IF NOT EXISTS "AppFeedbackPhoto_discardedAt_idx" ON "AppFeedbackPhoto"("discardedAt");

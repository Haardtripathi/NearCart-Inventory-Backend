CREATE TABLE "OrderCasePrivateNote" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "caseId" TEXT NOT NULL,
    "authorId" TEXT NOT NULL,
    "authorName" TEXT,
    "clientId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "OrderCasePrivateNote_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "OrderCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "OrderCasePrivateNote_caseId_authorId_clientId_key" ON "OrderCasePrivateNote"("caseId", "authorId", "clientId");
CREATE INDEX "OrderCasePrivateNote_caseId_createdAt_idx" ON "OrderCasePrivateNote"("caseId", "createdAt");

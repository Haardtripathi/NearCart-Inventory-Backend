ALTER TABLE "OrderCase" ADD COLUMN "assignedAgentId" TEXT REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "OrderCase" ADD COLUMN "assignmentRevision" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "OrderCase_assignedAgentId_status_idx" ON "OrderCase"("assignedAgentId", "status");

ALTER TABLE "SalesOrder" ADD COLUMN "evidenceHoldReason" TEXT;
ALTER TABLE "SalesOrder" ADD COLUMN "evidenceHoldRevision" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "SalesOrder" ADD COLUMN "driverPhotoCleanupAt" DATETIME;

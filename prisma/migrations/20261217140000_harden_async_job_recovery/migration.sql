ALTER TABLE "AsyncJob"
  ADD COLUMN "attempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "leaseToken" TEXT;

CREATE INDEX "AsyncJob_status_startedAt_idx"
  ON "AsyncJob"("status", "startedAt");

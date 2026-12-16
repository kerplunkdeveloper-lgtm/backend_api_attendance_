ALTER TABLE "ShootRequest" ADD COLUMN IF NOT EXISTS "travelHours" DECIMAL(5,2);
ALTER TABLE "OvertimeRequest" ADD COLUMN IF NOT EXISTS "sourceShootRequestId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "OvertimeRequest_employeeId_sourceShootRequestId_key"
  ON "OvertimeRequest"("employeeId", "sourceShootRequestId");

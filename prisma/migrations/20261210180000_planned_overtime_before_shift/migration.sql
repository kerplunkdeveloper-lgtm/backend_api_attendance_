ALTER TABLE "OvertimeRequest"
  ALTER COLUMN "attendanceId" DROP NOT NULL,
  ADD COLUMN "plannedDate" DATE;

UPDATE "OvertimeRequest" AS overtime
SET "plannedDate" = attendance."date"
FROM "Attendance" AS attendance
WHERE overtime."attendanceId" = attendance."id"
  AND overtime."plannedStartTime" IS NOT NULL
  AND overtime."plannedDate" IS NULL;

CREATE INDEX "OvertimeRequest_organizationId_employeeId_plannedDate_status_idx"
  ON "OvertimeRequest"("organizationId", "employeeId", "plannedDate", "status");

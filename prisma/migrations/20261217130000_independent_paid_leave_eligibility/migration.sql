ALTER TABLE "AttendancePolicy"
ADD COLUMN "leaveEligibilityActive" BOOLEAN NOT NULL DEFAULT TRUE;

-- Keep each organization's current paid-leave behavior while separating it
-- from the permission eligibility setting going forward.
UPDATE "AttendancePolicy"
SET "leaveEligibilityActive" = "permissionRequiresProbation";

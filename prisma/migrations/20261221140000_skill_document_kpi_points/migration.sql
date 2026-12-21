-- Skill documents: KPI points earned when HR verifies the document.
ALTER TABLE "EmployeeDocument" ADD COLUMN "kpiPoints" INTEGER NOT NULL DEFAULT 0;
CREATE INDEX "EmployeeDocument_organizationId_status_kpiPoints_idx" ON "EmployeeDocument"("organizationId", "status", "kpiPoints");

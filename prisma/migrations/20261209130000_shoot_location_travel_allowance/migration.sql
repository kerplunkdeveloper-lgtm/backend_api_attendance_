ALTER TABLE "ShootSettlement"
  ADD COLUMN "travelBranchId" TEXT,
  ADD COLUMN "travelLocationName" TEXT,
  ADD COLUMN "travelHoursSnapshot" DECIMAL(5,2),
  ADD COLUMN "travelAllowanceAmount" DECIMAL(10,2),
  ADD COLUMN "travelAllowancePayslipId" TEXT;

CREATE INDEX "ShootSettlement_travelBranchId_idx" ON "ShootSettlement"("travelBranchId");
CREATE INDEX "ShootSettlement_travelAllowancePayslipId_idx" ON "ShootSettlement"("travelAllowancePayslipId");

ALTER TABLE "ShootSettlement"
  ADD CONSTRAINT "ShootSettlement_travelBranchId_fkey"
    FOREIGN KEY ("travelBranchId") REFERENCES "Branch"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD CONSTRAINT "ShootSettlement_travelAllowancePayslipId_fkey"
    FOREIGN KEY ("travelAllowancePayslipId") REFERENCES "Payslip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

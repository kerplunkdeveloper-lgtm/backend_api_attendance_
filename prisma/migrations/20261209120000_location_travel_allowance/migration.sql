CREATE TYPE "TravelAllowanceStatus" AS ENUM ('PENDING', 'COMPLETED', 'APPROVED', 'REJECTED', 'PAID');

ALTER TABLE "Branch" ADD COLUMN "travelHours" DECIMAL(5,2);
UPDATE "Branch"
SET "travelHours" = CASE lower(trim("name"))
  WHEN 'chennai' THEN 4.00
  WHEN 'salem' THEN 5.00
  WHEN 'namakkal' THEN 6.00
  WHEN 'yercaud' THEN 6.00
  WHEN 'coimbatore' THEN 8.00
  ELSE NULL
END;

ALTER TABLE "AttendancePolicy"
  ADD COLUMN "travelAllowanceEnabled" BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN "travelAllowanceMultiplier" DECIMAL(4,2) NOT NULL DEFAULT 1.00;

ALTER TABLE "Payslip"
  ADD COLUMN "travelAllowance" DECIMAL(10,2) NOT NULL DEFAULT 0,
  ADD COLUMN "travelAllowanceBreakdown" JSONB;

CREATE TABLE "TravelAllowanceRequest" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "branchId" TEXT NOT NULL,
  "travelDate" DATE NOT NULL,
  "locationName" TEXT NOT NULL,
  "purpose" VARCHAR(1000) NOT NULL,
  "travelHours" DECIMAL(5,2) NOT NULL,
  "monthlySalarySnapshot" DECIMAL(12,2) NOT NULL,
  "payrollDaysSnapshot" INTEGER NOT NULL,
  "workingHoursSnapshot" DECIMAL(5,2) NOT NULL,
  "multiplierSnapshot" DECIMAL(4,2) NOT NULL,
  "allowanceAmount" DECIMAL(10,2) NOT NULL,
  "status" "TravelAllowanceStatus" NOT NULL DEFAULT 'PENDING',
  "completedAt" TIMESTAMP(3),
  "reviewedBy" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" TEXT,
  "paidAt" TIMESTAMP(3),
  "payslipId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TravelAllowanceRequest_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "TravelAllowanceReview" (
  "id" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "TravelAllowanceReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "TravelAllowanceRequest_employeeId_branchId_travelDate_key"
  ON "TravelAllowanceRequest"("employeeId", "branchId", "travelDate");
CREATE INDEX "TravelAllowanceRequest_organizationId_status_travelDate_idx"
  ON "TravelAllowanceRequest"("organizationId", "status", "travelDate");
CREATE INDEX "TravelAllowanceRequest_organizationId_employeeId_status_idx"
  ON "TravelAllowanceRequest"("organizationId", "employeeId", "status");
CREATE INDEX "TravelAllowanceRequest_payslipId_idx"
  ON "TravelAllowanceRequest"("payslipId");
CREATE INDEX "TravelAllowanceReview_requestId_createdAt_idx"
  ON "TravelAllowanceReview"("requestId", "createdAt");

ALTER TABLE "TravelAllowanceRequest"
  ADD CONSTRAINT "TravelAllowanceRequest_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "TravelAllowanceRequest_employeeId_fkey"
    FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  ADD CONSTRAINT "TravelAllowanceRequest_branchId_fkey"
    FOREIGN KEY ("branchId") REFERENCES "Branch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD CONSTRAINT "TravelAllowanceRequest_payslipId_fkey"
    FOREIGN KEY ("payslipId") REFERENCES "Payslip"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "TravelAllowanceReview"
  ADD CONSTRAINT "TravelAllowanceReview_requestId_fkey"
    FOREIGN KEY ("requestId") REFERENCES "TravelAllowanceRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

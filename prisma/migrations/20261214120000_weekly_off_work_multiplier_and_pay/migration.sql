ALTER TABLE "AttendancePolicy"
  ADD COLUMN "weeklyOffWorkMultiplier" DECIMAL(3,2) NOT NULL DEFAULT 1.0;

ALTER TABLE "Payslip"
  ADD COLUMN "weeklyOffWorkPay" DECIMAL(10,2) NOT NULL DEFAULT 0;

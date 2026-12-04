ALTER TABLE "Payslip"
  ADD COLUMN "overtimePayOverride" DECIMAL(10,2),
  ADD COLUMN "overtimeAdjustmentNote" TEXT,
  ADD COLUMN "overtimeAdjustedBy" TEXT,
  ADD COLUMN "overtimeAdjustedAt" TIMESTAMP(3);

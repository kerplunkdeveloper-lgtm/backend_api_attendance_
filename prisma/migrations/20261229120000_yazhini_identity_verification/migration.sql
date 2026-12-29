ALTER TABLE "YazhiniCall"
  ADD COLUMN "identityOtpHash" VARCHAR(64),
  ADD COLUMN "identityOtpExpiresAt" TIMESTAMP(3),
  ADD COLUMN "identityOtpSentAt" TIMESTAMP(3),
  ADD COLUMN "identityOtpSendCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "identityOtpAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "identityVerifiedAt" TIMESTAMP(3),
  ADD COLUMN "identityVerifiedUntil" TIMESTAMP(3),
  ADD COLUMN "identityOtpConsumedAt" TIMESTAMP(3);

CREATE INDEX "YazhiniCall_organizationId_employeeId_identityOtpSentAt_idx"
  ON "YazhiniCall"("organizationId", "employeeId", "identityOtpSentAt");

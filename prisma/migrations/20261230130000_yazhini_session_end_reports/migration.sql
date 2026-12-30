ALTER TABLE "YazhiniCall"
  ADD COLUMN "providerSessionId" TEXT,
  ADD COLUMN "sessionEndEventAt" TIMESTAMP(3),
  ADD COLUMN "sessionEndFingerprint" VARCHAR(64),
  ADD COLUMN "hrQueryCategory" VARCHAR(80),
  ADD COLUMN "resolutionStatus" VARCHAR(80),
  ADD COLUMN "reportedVerificationStatus" VARCHAR(80),
  ADD COLUMN "hrEscalation" BOOLEAN,
  ADD COLUMN "conversationLanguage" VARCHAR(40),
  ADD COLUMN "callSummary" VARCHAR(1000);

CREATE UNIQUE INDEX "YazhiniCall_providerSessionId_key" ON "YazhiniCall"("providerSessionId");

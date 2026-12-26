CREATE TABLE "YazhiniCall" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "employeeId" TEXT NOT NULL,
  "initiatedById" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'QUEUED',
  "employeeConsentAckAt" TIMESTAMP(3) NOT NULL,
  "employeeConsentAckBy" TEXT NOT NULL,
  "providerConversationId" TEXT,
  "providerCallSid" TEXT,
  "outcomeCode" TEXT,
  "capturedReason" VARCHAR(500),
  "startedAt" TIMESTAMP(3),
  "endedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "YazhiniCall_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "YazhiniCall_providerConversationId_key" ON "YazhiniCall"("providerConversationId");
CREATE UNIQUE INDEX "YazhiniCall_providerCallSid_key" ON "YazhiniCall"("providerCallSid");
CREATE INDEX "YazhiniCall_organizationId_createdAt_idx" ON "YazhiniCall"("organizationId", "createdAt");
CREATE INDEX "YazhiniCall_organizationId_employeeId_createdAt_idx" ON "YazhiniCall"("organizationId", "employeeId", "createdAt");
CREATE INDEX "YazhiniCall_organizationId_status_createdAt_idx" ON "YazhiniCall"("organizationId", "status", "createdAt");

ALTER TABLE "YazhiniCall" ADD CONSTRAINT "YazhiniCall_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "YazhiniCall" ADD CONSTRAINT "YazhiniCall_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "YazhiniCall" ADD CONSTRAINT "YazhiniCall_initiatedById_fkey" FOREIGN KEY ("initiatedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Company requests: equipment / software / furniture purchase workflow.
CREATE TABLE IF NOT EXISTS "CompanyRequest" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "requestNo" INTEGER NOT NULL,
  "requesterId" TEXT NOT NULL,
  "departmentId" TEXT,
  "category" TEXT NOT NULL,
  "particulars" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL DEFAULT 1,
  "requiredBy" DATE,
  "priority" TEXT NOT NULL DEFAULT 'NORMAL',
  "requestType" TEXT NOT NULL DEFAULT 'NEW',
  "specification" TEXT,
  "justification" TEXT NOT NULL,
  "indicativePrice" DECIMAL(12,2),
  "referenceUrl" TEXT,
  "status" TEXT NOT NULL DEFAULT 'SUBMITTED',
  "approvedById" TEXT,
  "approvedAt" TIMESTAMP(3),
  "decisionNote" TEXT,
  "finalCost" DECIMAL(12,2),
  "deliveryDate" DATE,
  "vendor" TEXT,
  "orderedAt" TIMESTAMP(3),
  "deliveredAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CompanyRequest_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CompanyRequest_organizationId_requestNo_key" ON "CompanyRequest"("organizationId", "requestNo");
CREATE INDEX IF NOT EXISTS "CompanyRequest_organizationId_status_idx" ON "CompanyRequest"("organizationId", "status");
CREATE INDEX IF NOT EXISTS "CompanyRequest_requesterId_createdAt_idx" ON "CompanyRequest"("requesterId", "createdAt");
CREATE INDEX IF NOT EXISTS "CompanyRequest_organizationId_deliveryDate_idx" ON "CompanyRequest"("organizationId", "deliveryDate");
ALTER TABLE "CompanyRequest" ADD CONSTRAINT "CompanyRequest_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CompanyRequest" ADD CONSTRAINT "CompanyRequest_requesterId_fkey" FOREIGN KEY ("requesterId") REFERENCES "Employee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "CompanyRequestEvent" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "actorUserId" TEXT,
  "actorName" TEXT,
  "action" TEXT NOT NULL,
  "note" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CompanyRequestEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CompanyRequestEvent_requestId_createdAt_idx" ON "CompanyRequestEvent"("requestId", "createdAt");
CREATE INDEX IF NOT EXISTS "CompanyRequestEvent_organizationId_idx" ON "CompanyRequestEvent"("organizationId");
ALTER TABLE "CompanyRequestEvent" ADD CONSTRAINT "CompanyRequestEvent_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "CompanyRequestEvent" ADD CONSTRAINT "CompanyRequestEvent_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "CompanyRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE IF NOT EXISTS "CompanyRequestSettings" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "monthlyBudget" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CompanyRequestSettings_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "CompanyRequestSettings_organizationId_key" ON "CompanyRequestSettings"("organizationId");
ALTER TABLE "CompanyRequestSettings" ADD CONSTRAINT "CompanyRequestSettings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

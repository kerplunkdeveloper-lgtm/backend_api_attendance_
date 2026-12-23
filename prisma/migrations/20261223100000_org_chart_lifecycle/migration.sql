-- Org chart lifecycle: assignments are ended (never deleted) when someone leaves, boxes keep their role and place in
-- the hierarchy and show as open positions, and every change is written to an append-only history.
ALTER TABLE "OrgChartNode"
  ADD COLUMN "departmentId" TEXT,
  ADD COLUMN "actingEmployeeId" TEXT;

ALTER TABLE "OrgChartMember"
  ADD COLUMN "assignedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  ADD COLUMN "endedAt" TIMESTAMP(3),
  ADD COLUMN "endReason" TEXT,
  ADD COLUMN "source" TEXT NOT NULL DEFAULT 'MANUAL';

CREATE INDEX "OrgChartMember_employeeId_endedAt_idx" ON "OrgChartMember"("employeeId", "endedAt");
CREATE INDEX "OrgChartNode_organizationId_departmentId_idx" ON "OrgChartNode"("organizationId", "departmentId");

-- One active assignment per person per box: stops a rehire or a repeated sync from duplicating the person.
CREATE UNIQUE INDEX "OrgChartMember_active_employee_unique" ON "OrgChartMember"("nodeId", "employeeId") WHERE "endedAt" IS NULL AND "employeeId" IS NOT NULL;

CREATE TABLE "OrgChartHistory" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "nodeId" TEXT,
  "employeeId" TEXT,
  "action" TEXT NOT NULL,
  "source" TEXT NOT NULL DEFAULT 'MANUAL',
  "previousValue" JSONB,
  "newValue" JSONB,
  "reason" TEXT,
  "performedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrgChartHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OrgChartHistory_organizationId_createdAt_idx" ON "OrgChartHistory"("organizationId", "createdAt");
CREATE INDEX "OrgChartHistory_nodeId_idx" ON "OrgChartHistory"("nodeId");
CREATE INDEX "OrgChartHistory_employeeId_idx" ON "OrgChartHistory"("employeeId");

ALTER TABLE "OrgChartHistory" ADD CONSTRAINT "OrgChartHistory_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

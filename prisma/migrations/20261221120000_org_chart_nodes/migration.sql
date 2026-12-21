-- Company structure chart: one row per box (Founder, Manager, HR, Developer ...), linked into a tree by parentId.
CREATE TABLE "OrgChartNode" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "parentId" TEXT,
  "title" TEXT NOT NULL,
  "personName" TEXT,
  "employeeId" TEXT,
  "color" TEXT NOT NULL DEFAULT 'indigo',
  "note" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "OrgChartNode_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OrgChartNode_organizationId_parentId_sortOrder_idx" ON "OrgChartNode"("organizationId", "parentId", "sortOrder");
CREATE INDEX "OrgChartNode_employeeId_idx" ON "OrgChartNode"("employeeId");

ALTER TABLE "OrgChartNode" ADD CONSTRAINT "OrgChartNode_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrgChartNode" ADD CONSTRAINT "OrgChartNode_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "OrgChartNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrgChartNode" ADD CONSTRAINT "OrgChartNode_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

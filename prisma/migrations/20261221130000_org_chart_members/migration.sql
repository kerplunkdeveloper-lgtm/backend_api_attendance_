-- A chart box can hold several people (for example two founders). Existing single people are copied across.
CREATE TABLE "OrgChartMember" (
  "id" TEXT NOT NULL,
  "nodeId" TEXT NOT NULL,
  "employeeId" TEXT,
  "personName" TEXT,
  "sortOrder" INTEGER NOT NULL DEFAULT 0,
  CONSTRAINT "OrgChartMember_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "OrgChartMember_nodeId_sortOrder_idx" ON "OrgChartMember"("nodeId", "sortOrder");
CREATE INDEX "OrgChartMember_employeeId_idx" ON "OrgChartMember"("employeeId");

ALTER TABLE "OrgChartMember" ADD CONSTRAINT "OrgChartMember_nodeId_fkey" FOREIGN KEY ("nodeId") REFERENCES "OrgChartNode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "OrgChartMember" ADD CONSTRAINT "OrgChartMember_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE SET NULL ON UPDATE CASCADE;

INSERT INTO "OrgChartMember" ("id", "nodeId", "employeeId", "personName", "sortOrder")
SELECT gen_random_uuid()::text, "id", "employeeId", "personName", 0
FROM "OrgChartNode"
WHERE "employeeId" IS NOT NULL OR "personName" IS NOT NULL;

ALTER TABLE "OrgChartNode" DROP CONSTRAINT "OrgChartNode_employeeId_fkey";
DROP INDEX "OrgChartNode_employeeId_idx";
ALTER TABLE "OrgChartNode" DROP COLUMN "employeeId", DROP COLUMN "personName";

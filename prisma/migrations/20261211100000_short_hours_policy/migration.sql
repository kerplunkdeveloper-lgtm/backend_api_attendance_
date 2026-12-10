CREATE TABLE IF NOT EXISTS "ShortHoursPolicy" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "effectiveFrom" DATE NOT NULL,
  "effectiveTo" DATE,
  "tiers" JSONB NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "remarks" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ShortHoursPolicy_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ShortHoursPolicy_organizationId_isActive_effectiveFrom_idx"
  ON "ShortHoursPolicy"("organizationId", "isActive", "effectiveFrom");

ALTER TABLE "ShortHoursPolicy" ADD CONSTRAINT "ShortHoursPolicy_organizationId_fkey"
  FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

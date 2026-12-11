-- Travel locations become their own table so they never show up as branches
-- (branch list, map, employee branch pickers, plan branch limit).

CREATE TABLE IF NOT EXISTS "TravelLocation" (
  "id" TEXT NOT NULL,
  "organizationId" TEXT NOT NULL,
  "name" TEXT NOT NULL,
  "address" TEXT,
  "travelHours" DECIMAL(5,2),
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "TravelLocation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "TravelLocation_organizationId_isActive_idx" ON "TravelLocation"("organizationId", "isActive");

DO $$ BEGIN
  ALTER TABLE "TravelLocation"
    ADD CONSTRAINT "TravelLocation_organizationId_fkey"
    FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 1) Copy every configured travel destination (and anything a claim/settlement points at), keeping the
--    same id so existing claims and settlements keep working.
INSERT INTO "TravelLocation" ("id", "organizationId", "name", "address", "travelHours", "isActive", "createdAt", "updatedAt")
SELECT b."id", b."organizationId", b."name", b."address", b."travelHours", true, b."createdAt", CURRENT_TIMESTAMP
FROM "Branch" b
WHERE b."travelHours" IS NOT NULL
   OR b."id" IN (SELECT "branchId" FROM "TravelAllowanceRequest")
   OR b."id" IN (SELECT "travelBranchId" FROM "ShootSettlement" WHERE "travelBranchId" IS NOT NULL)
ON CONFLICT ("id") DO NOTHING;

-- 2) Point travel claims and shoot settlements at the new table.
ALTER TABLE "TravelAllowanceRequest" DROP CONSTRAINT IF EXISTS "TravelAllowanceRequest_branchId_fkey";
ALTER TABLE "TravelAllowanceRequest"
  ADD CONSTRAINT "TravelAllowanceRequest_branchId_fkey"
  FOREIGN KEY ("branchId") REFERENCES "TravelLocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "ShootSettlement" DROP CONSTRAINT IF EXISTS "ShootSettlement_travelBranchId_fkey";
ALTER TABLE "ShootSettlement"
  ADD CONSTRAINT "ShootSettlement_travelBranchId_fkey"
  FOREIGN KEY ("travelBranchId") REFERENCES "TravelLocation"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- 3) Remove the travel-only rows that were wrongly created as branches. A row is removed only when it
--    has no map pin AND nothing references it. "Nothing" means every table with a branchId column
--    (employees, attendance, holidays, leaves, onboarding, assets, ...) plus real foreign keys, because
--    several of those columns are plain text with no database-level foreign key.
--    Real branches (any pin, or any reference) are never touched.
DO $$
DECLARE
  candidate RECORD;
  ref RECORD;
  in_use BOOLEAN;
BEGIN
  FOR candidate IN
    SELECT b."id" FROM "Branch" b
    WHERE b."travelHours" IS NOT NULL AND b."latitude" IS NULL AND b."longitude" IS NULL
  LOOP
    in_use := false;
    FOR ref IN
      SELECT cl.relname AS tbl, a.attname AS col
      FROM pg_attribute a
      JOIN pg_class cl ON cl.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = current_schema() AND cl.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attname = 'branchId'
        AND cl.relname NOT IN ('Branch', 'TravelLocation', 'TravelAllowanceRequest')
      UNION
      SELECT cl.relname, a.attname
      FROM pg_constraint c
      JOIN pg_class cl ON cl.oid = c.conrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid = '"Branch"'::regclass
    LOOP
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE %I = $1)', ref.tbl, ref.col) INTO in_use USING candidate."id";
      EXIT WHEN in_use;
    END LOOP;
    IF NOT in_use THEN
      BEGIN
        DELETE FROM "Branch" WHERE "id" = candidate."id";
      EXCEPTION WHEN foreign_key_violation THEN NULL;
      END;
    END IF;
  END LOOP;
END $$;

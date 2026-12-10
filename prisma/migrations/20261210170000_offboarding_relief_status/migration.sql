-- Older settlement completion marked every exit as terminated. Preserve the
-- exit type and correct voluntary/retirement separations to their closed state.
UPDATE "EmployeeExit"
SET "status" = 'SETTLED'
WHERE "status" = 'TERMINATED'
  AND "exitType" <> 'TERMINATION';

UPDATE "Employee"
SET "status" = 'INACTIVE'
WHERE "status" = 'TERMINATED'
  AND EXISTS (
    SELECT 1
    FROM "EmployeeExit" e
    WHERE e."employeeId" = "Employee"."id"
      AND e."status" = 'SETTLED'
      AND e."exitType" <> 'TERMINATION'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM "EmployeeExit" termination
    WHERE termination."employeeId" = "Employee"."id"
      AND termination."exitType" = 'TERMINATION'
      AND termination."status" = 'TERMINATED'
  );

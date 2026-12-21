-- Approved unpaid (loss of pay) leave was never counted against the employee's leave balance.
-- Recompute used days for every unpaid leave type from the approved requests, per employee and year.
-- It sets the total (not an increment), so running it again changes nothing.
INSERT INTO "LeaveBalance" ("id", "organizationId", "employeeId", "leaveTypeId", "year", "allocatedDays", "usedDays", "grantedDays", "createdAt", "updatedAt")
SELECT gen_random_uuid()::text,
       r."organizationId",
       r."employeeId",
       r."leaveTypeId",
       EXTRACT(YEAR FROM r."startDate")::int,
       LEAST(lt."daysAllowed", 999),
       LEAST(SUM(r."totalDays"), 999.9),
       0,
       CURRENT_TIMESTAMP,
       CURRENT_TIMESTAMP
FROM "LeaveRequest" r
JOIN "LeaveType" lt ON lt."id" = r."leaveTypeId"
WHERE r."status" = 'APPROVED' AND lt."isPaid" = false
GROUP BY r."organizationId", r."employeeId", r."leaveTypeId", EXTRACT(YEAR FROM r."startDate"), lt."daysAllowed"
ON CONFLICT ("employeeId", "leaveTypeId", "year")
DO UPDATE SET "usedDays" = EXCLUDED."usedDays", "updatedAt" = CURRENT_TIMESTAMP;

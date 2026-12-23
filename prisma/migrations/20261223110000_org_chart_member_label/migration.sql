-- A short label shown under each person on the company chart (Owner, Partner, Co-founder ...). Chart-only: it never
-- changes the employee's designation, role or permissions.
ALTER TABLE "OrgChartMember" ADD COLUMN "label" TEXT;

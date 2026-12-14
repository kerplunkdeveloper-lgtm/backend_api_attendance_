const prisma = require("../config/database");
const { workingDaysFromWeeklyOff } = require("../utils/policyValidation");

const DAY_MS = 86400000;
const MAX_RANGE_DAYS = 62;

const keyOf = (date) => new Date(date).toISOString().slice(0, 10);
const httpError = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const parseDay = (value, label) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || "")) || Number.isNaN(date.getTime()) || keyOf(date) !== value) {
    throw httpError(`${label} must be a date in YYYY-MM-DD format`);
  }
  return date;
};

/** Whole-company rows always apply; branch rows only to that branch. */
const branchScope = (branchId) => [{ branchId: null }, ...(branchId ? [{ branchId }] : [])];

const datesBetween = (start, end) => {
  const days = [];
  for (let t = start.getTime(); t <= end.getTime(); t += DAY_MS) days.push(new Date(t));
  return days;
};

/** YYYY-MM-DD keys of company leave inside a range. Leave requests must not be charged for these. */
async function companyLeaveDateKeys(db, organizationId, branchId, start, end) {
  const rows = await db.companyLeave.findMany({
    where: { organizationId, startDate: { lte: end }, endDate: { gte: start }, OR: branchScope(branchId) },
    select: { startDate: true, endDate: true },
  });
  return new Set(rows.flatMap((row) => datesBetween(row.startDate, row.endDate).map(keyOf)));
}

/**
 * Every day off between two dates for the signed-in person: company leave, holidays and weekly offs,
 * using the same precedence as punching (company leave, then holiday, then weekly off).
 * Accounts without an employee profile see the whole company's calendar.
 */
async function getDayOffCalendar(organizationId, userId, { from, to } = {}) {
  const start = parseDay(from, "From");
  const end = parseDay(to, "To");
  if (end < start) throw httpError("To date cannot be before the From date");
  if ((end - start) / DAY_MS >= MAX_RANGE_DAYS) throw httpError(`Ask for at most ${MAX_RANGE_DAYS} days at a time`);

  const employee = await prisma.employee.findFirst({ where: { userId, organizationId }, include: { shift: true } });
  const scope = employee ? { OR: branchScope(employee.branchId) } : {};

  const [holidays, companyLeaves, overrides, defaultShift, policy] = await Promise.all([
    prisma.holiday.findMany({
      where: { organizationId, date: { gte: start, lte: end }, ...scope },
      select: { date: true, name: true, isOptional: true, branch: { select: { name: true } } },
    }),
    prisma.companyLeave.findMany({
      where: { organizationId, startDate: { lte: end }, endDate: { gte: start }, ...scope },
      select: { startDate: true, endDate: true, title: true, isPaid: true, branch: { select: { name: true } } },
    }),
    employee
      ? prisma.shiftOverride.findMany({ where: { employeeId: employee.id, date: { gte: start, lte: end } }, include: { shift: true } })
      : [],
    employee && !employee.shift
      ? prisma.shift.findFirst({ where: { organizationId }, orderBy: { createdAt: "asc" } })
      : null,
    prisma.attendancePolicy.findUnique({ where: { organizationId }, select: { weeklyOffDays: true } }),
  ]);

  const overrideByDay = new Map(overrides.map((row) => [keyOf(row.date), row.shift]));
  const companyWorkingDays = workingDaysFromWeeklyOff(policy?.weeklyOffDays ?? "0") || "1,2,3,4,5,6";
  const named = (title, branch) => (!employee && branch?.name ? `${title} (${branch.name})` : title);

  return datesBetween(start, end).flatMap((date) => {
    const key = keyOf(date);
    const leave = companyLeaves.find((row) => keyOf(row.startDate) <= key && keyOf(row.endDate) >= key);
    if (leave) return [{ date: key, kind: "COMPANY_LEAVE", title: named(leave.title, leave.branch), isPaid: leave.isPaid }];

    const holiday = holidays.find((row) => keyOf(row.date) === key && !row.isOptional);
    if (holiday) return [{ date: key, kind: "HOLIDAY", title: named(holiday.name, holiday.branch) }];

    const shift = overrideByDay.get(key) || employee?.shift || defaultShift;
    const workingDays = String(shift?.workingDays || companyWorkingDays).split(",").map(Number);
    if (!workingDays.includes(date.getUTCDay())) return [{ date: key, kind: "WEEK_OFF", title: "Week off" }];

    // Optional holidays are still working days, so they are only a note on the calendar.
    const optional = holidays.find((row) => keyOf(row.date) === key);
    return optional ? [{ date: key, kind: "OPTIONAL_HOLIDAY", title: named(optional.name, optional.branch) }] : [];
  });
}

module.exports = { getDayOffCalendar, companyLeaveDateKeys };

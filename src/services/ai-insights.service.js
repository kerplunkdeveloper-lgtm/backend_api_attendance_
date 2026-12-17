/**
 * Read-only analysis tools for the AI assistant: report explanations, month
 * trends, overtime by department and a payroll pre-check. Each function scopes
 * its queries to the caller's organization (and department for managers) and
 * returns compact, verified figures; the model only explains them.
 */
const prisma = require("../config/database");
const { attendanceAnalytics } = require("./analytics.service");
const { WORKING_STATUSES } = require("../utils/employeeStatus");
const { DEFAULT_TIMEZONE, getLocalDateOnly } = require("../utils/datetime");

const TEAM_ROLES = ["MANAGER", "HR", "COMPANY_ADMIN", "SUPER_ADMIN"];
const SALARY_ROLES = ["HR", "COMPANY_ADMIN", "SUPER_ADMIN"];
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const num = (value) => Number(value?.toJSON ? value.toJSON() : value || 0);
const round = (value, places = 1) => Math.round(Number(value || 0) * 10 ** places) / 10 ** places;
const pad = (value) => String(value).padStart(2, "0");
const monthRange = (year, month) => ({ from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(new Date(Date.UTC(year, month, 0)).getUTCDate())}` });

function assertTeam(user) {
  if (!TEAM_ROLES.includes(user?.role)) throw fail("Team reports are available only to managers, HR, and administrators.", 403);
  if (user.role === "MANAGER" && !user.employee?.departmentId) throw fail("Your manager scope is not configured.", 403);
}

function assertSalary(user) {
  if (!SALARY_ROLES.includes(user?.role)) throw fail("Payroll checks are available only to HR and administrators.", 403);
}

function todayParts(user) {
  const today = getLocalDateOnly(new Date(), user.organization?.timezone || DEFAULT_TIMEZONE);
  return { year: today.getUTCFullYear(), month: today.getUTCMonth() + 1, key: today.toISOString().slice(0, 10) };
}

function resolvePeriod(user, args = {}) {
  const now = todayParts(user);
  if (args.from || args.to) {
    const from = String(args.from || "").slice(0, 10);
    const to = String(args.to || now.key).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) throw fail("Give a valid from and to date in YYYY-MM-DD format.");
    const days = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / 86400000;
    if (days > 366) throw fail("The report range can be at most one year.");
    return { from, to };
  }
  const year = Number(args.year) || now.year;
  const month = Number(args.month) || now.month;
  if (!Number.isInteger(year) || year < 2000 || year > 2200 || !Number.isInteger(month) || month < 1 || month > 12) throw fail("Invalid month or year.");
  const range = monthRange(year, month);
  // A month that is still running ends today, not on its last calendar day.
  if (range.to > now.key && range.from <= now.key) range.to = now.key;
  return range;
}

const employeeLine = (row) => ({ name: row.employeeName, code: row.employeeCode, department: row.departmentName, attendanceRate: row.attendanceRate, lateRecords: row.lateRecords, missingPunchOut: row.missingPunchOut, overtimeHours: round(row.overtimeMinutes / 60) });

/** The same figures as the Employee performance KPIs report, trimmed for the model. */
async function getWorkforceKpiReport(user, args = {}) {
  assertTeam(user);
  const range = resolvePeriod(user, args);
  const report = await attendanceAnalytics(user, range);
  const employees = report.employees || [];
  const withRate = employees.filter((row) => row.attendanceRate !== null);
  const byAsc = (key) => [...withRate].sort((a, b) => a[key] - b[key]);
  const byDesc = (key) => [...employees].sort((a, b) => (b[key] || 0) - (a[key] || 0)).filter((row) => (row[key] || 0) > 0);
  const departments = new Map();
  for (const row of employees) {
    const item = departments.get(row.departmentName) || { department: row.departmentName, employees: 0, rateSum: 0, rated: 0, lateRecords: 0, missingPunchOut: 0, overtimeMinutes: 0 };
    item.employees += 1; item.lateRecords += row.lateRecords || 0; item.missingPunchOut += row.missingPunchOut || 0; item.overtimeMinutes += row.overtimeMinutes || 0;
    if (row.attendanceRate !== null) { item.rateSum += row.attendanceRate; item.rated += 1; }
    departments.set(row.departmentName, item);
  }
  return {
    report: "Employee performance KPIs",
    scope: report.scope,
    range: report.range,
    totals: { ...report.totals, workingHours: round(report.totals.workingMinutes / 60), overtimeHours: round(report.totals.overtimeMinutes / 60) },
    byStatus: report.byStatus,
    byDepartment: [...departments.values()].map(({ rateSum, rated, overtimeMinutes, ...item }) => ({ ...item, averageAttendanceRate: rated ? round(rateSum / rated) : null, overtimeHours: round(overtimeMinutes / 60) })).sort((a, b) => (a.averageAttendanceRate ?? 101) - (b.averageAttendanceRate ?? 101)),
    lowestAttendance: byAsc("attendanceRate").slice(0, 5).map(employeeLine),
    mostLate: byDesc("lateRecords").slice(0, 5).map(employeeLine),
    mostMissingPunchOut: byDesc("missingPunchOut").slice(0, 5).map(employeeLine),
    mostOvertime: byDesc("overtimeMinutes").slice(0, 5).map(employeeLine),
    notes: "Attendance rate uses scheduled workdays after holidays and approved leave. Company admins are excluded from the report.",
  };
}

/** Month-by-month attendance figures, oldest first, so the model can compare. */
async function getAttendanceTrend(user, args = {}) {
  assertTeam(user);
  const months = Math.min(Math.max(Number(args.months) || 3, 2), 6);
  const now = todayParts(user);
  const periods = [];
  for (let offset = months - 1; offset >= 0; offset -= 1) {
    const date = new Date(Date.UTC(now.year, now.month - 1 - offset, 1));
    periods.push({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 });
  }
  const rows = [];
  for (const period of periods) {
    const range = resolvePeriod(user, period);
    const report = await attendanceAnalytics(user, range);
    const totals = report.totals;
    rows.push({ month: `${period.year}-${pad(period.month)}`, partialMonth: range.to === now.key, employees: totals.employees, averageAttendanceRate: totals.averageAttendanceRate, lateRate: totals.lateRate, lateRecords: totals.lateRecords, missingPunchOut: totals.missingPunchOut, approvedLeaveRequests: totals.approvedLeaveRequests, workingHours: round(totals.workingMinutes / 60), overtimeHours: round(totals.overtimeMinutes / 60), absentRecords: report.byStatus?.ABSENT || 0, wfhRecords: report.byStatus?.WORK_FROM_HOME || 0 });
  }
  const change = (key) => {
    const first = rows[0]?.[key]; const last = rows[rows.length - 1]?.[key];
    return first == null || last == null ? null : round(last - first);
  };
  return { scope: user.role === "MANAGER" ? "department" : "organization", months: rows, changeFromFirstToLast: { averageAttendanceRate: change("averageAttendanceRate"), lateRate: change("lateRate"), overtimeHours: change("overtimeHours"), absentRecords: change("absentRecords") }, notes: "The current month is partial until it ends; compare rates rather than totals for it." };
}

/** Overtime hours by department; overtime pay is added only for salary roles. */
async function getOvertimeByDepartment(user, args = {}) {
  assertTeam(user);
  const range = resolvePeriod(user, args);
  const report = await attendanceAnalytics(user, range);
  const departments = new Map();
  for (const row of report.employees || []) {
    const item = departments.get(row.departmentName) || { department: row.departmentName, employees: 0, employeesWithOvertime: 0, overtimeMinutes: 0 };
    item.employees += 1; item.overtimeMinutes += row.overtimeMinutes || 0; if ((row.overtimeMinutes || 0) > 0) item.employeesWithOvertime += 1;
    departments.set(row.departmentName, item);
  }
  let payByDepartment = null;
  if (SALARY_ROLES.includes(user.role)) {
    const [year, month] = range.from.split("-").map(Number);
    const payslips = await prisma.payslip.findMany({ where: { organizationId: user.organizationId, year, month }, select: { overtimePay: true, employee: { select: { department: { select: { name: true } } } } } });
    payByDepartment = new Map();
    for (const slip of payslips) {
      const name = slip.employee?.department?.name || "Unassigned";
      payByDepartment.set(name, (payByDepartment.get(name) || 0) + num(slip.overtimePay));
    }
  }
  const rows = [...departments.values()].map(({ overtimeMinutes, ...item }) => ({ ...item, overtimeHours: round(overtimeMinutes / 60), ...(payByDepartment ? { overtimePay: round(payByDepartment.get(item.department) || 0, 2) } : {}) })).sort((a, b) => b.overtimeHours - a.overtimeHours);
  return { scope: report.scope, range: report.range, departments: rows, totalOvertimeHours: round(rows.reduce((sum, row) => sum + row.overtimeHours, 0)), overtimePayIncluded: Boolean(payByDepartment), notes: payByDepartment ? "Overtime pay comes from generated payslips for the month; months without payslips show 0." : "Overtime pay is visible only to HR and administrators." };
}

/**
 * Checks that catch payroll mistakes before payslips are released. It reports
 * issues and next actions only; it never changes payroll.
 */
async function getPayrollPreCheck(user, args = {}) {
  assertSalary(user);
  const now = todayParts(user);
  const year = Number(args.year) || now.year;
  const month = Number(args.month) || now.month;
  if (!Number.isInteger(year) || year < 2000 || year > 2200 || !Number.isInteger(month) || month < 1 || month > 12) throw fail("Invalid payroll month.");
  const organizationId = user.organizationId;
  const previous = month === 1 ? { year: year - 1, month: 12 } : { year, month: month - 1 };
  const from = new Date(Date.UTC(year, month - 1, 1));
  const to = new Date(Date.UTC(year, month, 1));
  const employeeSelect = { id: true, employeeCode: true, firstName: true, lastName: true, department: { select: { name: true } } };
  const nameOf = (employee) => `${employee?.firstName || ""} ${employee?.lastName || ""}`.trim();

  const [employees, payslips, previousPayslips, missingPunchOuts, pendingLeave, pendingOvertime, pendingCorrections, pendingExpenses] = await Promise.all([
    prisma.employee.findMany({ where: { organizationId, deletedAt: null, status: { in: WORKING_STATUSES }, OR: [{ dateOfJoining: null }, { dateOfJoining: { lt: to } }] }, select: { ...employeeSelect, salaryStructure: { select: { id: true, monthlyCtc: true } } }, take: 5000 }),
    prisma.payslip.findMany({ where: { organizationId, year, month }, select: { employeeId: true, status: true, netSalary: true, grossSalary: true, unpaidLeaveDays: true, deductionsTotal: true } }),
    prisma.payslip.findMany({ where: { organizationId, year: previous.year, month: previous.month }, select: { employeeId: true, netSalary: true } }),
    prisma.attendance.groupBy({ by: ["employeeId"], where: { organizationId, date: { gte: from, lt: to }, checkIn: { not: null }, checkOut: null }, _count: { _all: true } }),
    prisma.leaveRequest.count({ where: { organizationId, status: "PENDING", startDate: { lt: to }, endDate: { gte: from } } }),
    prisma.overtimeRequest.count({ where: { organizationId, status: "PENDING" } }),
    prisma.attendanceCorrection.count({ where: { organizationId, status: "PENDING", date: { gte: from, lt: to } } }),
    prisma.expenseClaim.count({ where: { organizationId, status: "PENDING" } }),
  ]);

  const byId = new Map(employees.map((employee) => [employee.id, employee]));
  const slipById = new Map(payslips.map((slip) => [slip.employeeId, slip]));
  const previousById = new Map(previousPayslips.map((slip) => [slip.employeeId, num(slip.netSalary)]));
  const issues = [];
  const add = (severity, type, employee, explanation, nextAction) => issues.push({ severity, type, employee: employee ? nameOf(employee) : null, employeeCode: employee?.employeeCode || null, department: employee?.department?.name || null, explanation, nextAction });

  for (const employee of employees) {
    if (!employee.salaryStructure) add("HIGH", "MISSING_SALARY_STRUCTURE", employee, "No salary structure is set, so payroll cannot be calculated.", "Open the employee's salary details and add a salary structure.");
  }
  if (payslips.length) {
    for (const employee of employees) {
      if (employee.salaryStructure && !slipById.has(employee.id)) add("MEDIUM", "MISSING_PAYSLIP", employee, "An active employee has no payslip for this month.", "Regenerate the payroll preview after fixing their data.");
    }
  }
  for (const slip of payslips) {
    const employee = byId.get(slip.employeeId) || { id: slip.employeeId };
    const net = num(slip.netSalary);
    if (net <= 0) add("HIGH", "ZERO_OR_NEGATIVE_NET", employee, `Net salary is ${net}.`, "Check deductions, loan recovery and unpaid leave for this employee.");
    const before = previousById.get(slip.employeeId);
    if (before && before > 0 && net > 0) {
      const change = ((net - before) / before) * 100;
      if (Math.abs(change) >= 25) add("MEDIUM", "LARGE_NET_CHANGE", employee, `Net salary changed ${round(change)}% from last month (${round(before, 2)} → ${round(net, 2)}).`, "Confirm the change is expected: increments, unpaid leave, overtime or deductions.");
    }
    if (num(slip.unpaidLeaveDays) >= 3) add("LOW", "HIGH_UNPAID_LEAVE", employee, `${num(slip.unpaidLeaveDays)} unpaid leave days are deducted.`, "Confirm the unpaid days with the attendance and leave records.");
  }
  for (const row of missingPunchOuts) {
    const employee = byId.get(row.employeeId);
    if (employee && row._count._all >= 2) add("MEDIUM", "MISSING_PUNCH_OUTS", employee, `${row._count._all} days this month have a punch-in but no punch-out.`, "Resolve these with attendance corrections before finalising payroll.");
  }
  const pending = { leaveRequests: pendingLeave, overtimeRequests: pendingOvertime, attendanceCorrections: pendingCorrections, expenseClaims: pendingExpenses };
  const pendingTotal = Object.values(pending).reduce((sum, value) => sum + value, 0);
  if (pendingTotal) add("MEDIUM", "PENDING_APPROVALS", null, `${pendingTotal} pending request(s) can still change this month's pay: ${pendingLeave} leave, ${pendingOvertime} overtime, ${pendingCorrections} attendance correction, ${pendingExpenses} expense.`, "Review pending approvals before generating or finalising payroll.");

  const severityRank = { HIGH: 0, MEDIUM: 1, LOW: 2 };
  issues.sort((a, b) => severityRank[a.severity] - severityRank[b.severity]);
  const statusCounts = payslips.reduce((acc, slip) => ({ ...acc, [slip.status]: (acc[slip.status] || 0) + 1 }), {});
  return {
    period: { year, month },
    activeEmployees: employees.length,
    payslipsGenerated: payslips.length,
    payslipStatus: statusCounts,
    totals: payslips.length ? { gross: round(payslips.reduce((sum, slip) => sum + num(slip.grossSalary), 0), 2), deductions: round(payslips.reduce((sum, slip) => sum + num(slip.deductionsTotal), 0), 2), net: round(payslips.reduce((sum, slip) => sum + num(slip.netSalary), 0), 2) } : null,
    pending,
    counts: { total: issues.length, high: issues.filter((item) => item.severity === "HIGH").length, medium: issues.filter((item) => item.severity === "MEDIUM").length, low: issues.filter((item) => item.severity === "LOW").length },
    issues: issues.slice(0, 60),
    truncated: issues.length > 60,
    notes: payslips.length ? "Read-only check. Nothing in payroll was changed." : "No payslips are generated for this month yet, so only setup and pending-approval checks ran. Read-only; nothing was changed.",
  };
}

module.exports = { getWorkforceKpiReport, getAttendanceTrend, getOvertimeByDepartment, getPayrollPreCheck, resolvePeriod };

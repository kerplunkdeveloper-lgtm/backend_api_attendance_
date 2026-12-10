const prisma = require("../config/database");
const { WORKING_STATUSES } = require("../utils/employeeStatus");

const dayKey = (date) => new Date(date).toISOString().slice(0, 10);
const dateFromKey = (key) => new Date(`${key}T00:00:00.000Z`);
const dayKeysBetween = (start, end) => {
  const days = [];
  const cursor = dateFromKey(dayKey(start));
  const last = dateFromKey(dayKey(end));
  while (cursor <= last) {
    days.push(dayKey(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return days;
};
const shiftDays = (value) => new Set(String(value || "1,2,3,4,5,6").split(",").map((item) => Number(item.trim())).filter((item) => Number.isInteger(item) && item >= 0 && item <= 6));
const scheduledFor = (employee, key, overrides) => {
  const override = overrides.get(`${employee.id}:${key}`);
  const weekday = dateFromKey(key).getUTCDay();
  return shiftDays(override?.workingDays ?? employee.shift?.workingDays).has(weekday);
};
const percent = (numerator, denominator) => denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null;

async function attendanceAnalytics(user, query = {}) {
  const to = query.to ? new Date(`${query.to}T00:00:00.000Z`) : new Date();
  const from = query.from ? new Date(`${query.from}T00:00:00.000Z`) : new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from > to) { const error = new Error("A valid date range is required."); error.statusCode = 400; throw error; }
  const employeeScope = { organizationId: user.organizationId, deletedAt: null, status: { in: WORKING_STATUSES }, user: { role: { notIn: ["SUPER_ADMIN", "COMPANY_ADMIN"] } }, ...(user.role === "MANAGER" ? { departmentId: user.employee?.departmentId } : {}) };
  if (user.role === "MANAGER" && !user.employee?.departmentId) { const error = new Error("Your manager scope is not configured."); error.statusCode = 403; throw error; }
  const [employees, rows, leaves, holidays, companyLeaves, shiftOverrides] = await Promise.all([
    prisma.employee.findMany({ where: employeeScope, select: { id: true, employeeCode: true, firstName: true, lastName: true, designation: true, dateOfJoining: true, lastWorkingDay: true, branchId: true, departmentId: true, branch: { select: { name: true } }, department: { select: { name: true } }, shift: { select: { workingDays: true } } }, orderBy: [{ firstName: "asc" }, { lastName: "asc" }] }),
    prisma.attendance.findMany({ where: { organizationId: user.organizationId, date: { gte: from, lte: to }, employee: employeeScope }, select: { employeeId: true, date: true, status: true, lateMinutes: true, workingMinutes: true, overtimeMinutes: true, checkIn: true, checkOut: true, branchId: true, branch: { select: { name: true } } } }),
    prisma.leaveRequest.findMany({ where: { organizationId: user.organizationId, status: "APPROVED", startDate: { lte: to }, endDate: { gte: from }, employee: employeeScope }, select: { employeeId: true, startDate: true, endDate: true, totalDays: true } }),
    prisma.holiday.findMany({ where: { organizationId: user.organizationId, date: { gte: from, lte: to }, isOptional: false }, select: { date: true, branchId: true } }),
    prisma.companyLeave.findMany({ where: { organizationId: user.organizationId, startDate: { lte: to }, endDate: { gte: from } }, select: { startDate: true, endDate: true, branchId: true } }),
    prisma.shiftOverride.findMany({ where: { organizationId: user.organizationId, date: { gte: from, lte: to }, employee: employeeScope }, select: { employeeId: true, date: true, shift: { select: { workingDays: true } } } }),
  ]);

  const overrideDays = new Map(shiftOverrides.map((item) => [`${item.employeeId}:${dayKey(item.date)}`, item.shift]));
  const holidaysByDay = new Map();
  for (const holiday of holidays) {
    const key = dayKey(holiday.date);
    const branchIds = holidaysByDay.get(key) || new Set();
    branchIds.add(holiday.branchId || "*");
    holidaysByDay.set(key, branchIds);
  }
  const employeeLeaves = new Map();
  for (const leave of leaves) {
    const items = employeeLeaves.get(leave.employeeId) || [];
    items.push(leave);
    employeeLeaves.set(leave.employeeId, items);
  }
  const companyLeaveDays = new Map();
  for (const leave of companyLeaves) {
    const leaveStart = leave.startDate < from ? from : leave.startDate;
    const leaveEnd = leave.endDate > to ? to : leave.endDate;
    for (const key of dayKeysBetween(leaveStart, leaveEnd)) {
      const branchIds = companyLeaveDays.get(key) || new Set();
      branchIds.add(leave.branchId || "*");
      companyLeaveDays.set(key, branchIds);
    }
  }
  const isCalendarClosed = (employee, key) => {
    const holidayBranches = holidaysByDay.get(key);
    const companyBranches = companyLeaveDays.get(key);
    return Boolean(holidayBranches?.has("*") || (employee.branchId && holidayBranches?.has(employee.branchId)) || companyBranches?.has("*") || (employee.branchId && companyBranches?.has(employee.branchId)));
  };
  const periodDays = dayKeysBetween(from, to);
  const employeeMetrics = new Map(employees.map((employee) => {
    const activeFrom = employee.dateOfJoining && dayKey(employee.dateOfJoining) > dayKey(from) ? dayKey(employee.dateOfJoining) : dayKey(from);
    const activeTo = employee.lastWorkingDay && dayKey(employee.lastWorkingDay) < dayKey(to) ? dayKey(employee.lastWorkingDay) : dayKey(to);
    const expectedKeys = activeFrom <= activeTo ? periodDays.filter((key) => key >= activeFrom && key <= activeTo && scheduledFor(employee, key, overrideDays) && !isCalendarClosed(employee, key)) : [];
    let approvedLeaveDays = 0;
    for (const leave of employeeLeaves.get(employee.id) || []) {
      const leaveStart = dayKey(leave.startDate);
      const leaveEnd = dayKey(leave.endDate);
      const leaveScheduledDays = periodDays.filter((key) => key >= leaveStart && key <= leaveEnd && scheduledFor(employee, key, overrideDays) && !isCalendarClosed(employee, key)).length;
      if (!leaveScheduledDays) continue;
      const selectedScheduledDays = expectedKeys.filter((key) => key >= leaveStart && key <= leaveEnd).length;
      const totalRequestedDays = Math.max(0, Number(leave.totalDays) || 0);
      approvedLeaveDays += Math.min(selectedScheduledDays, totalRequestedDays * (selectedScheduledDays / leaveScheduledDays));
    }
    return [employee.id, { employee, expectedWorkDays: Math.max(0, expectedKeys.length - approvedLeaveDays), attendanceRecords: 0, attendedDays: 0, lateRecords: 0, missingPunchOut: 0, workingMinutes: 0, overtimeMinutes: 0, statuses: {} }];
  }));

  const byStatus = {};
  const daily = new Map();
  const byBranch = new Map();
  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] || 0) + 1;
    const day = dayKey(row.date);
    const item = daily.get(day) || { date: day, records: 0, late: 0, workingMinutes: 0, overtimeMinutes: 0, missingPunchOut: 0 };
    item.records += 1; item.late += row.status === "LATE" || row.lateMinutes > 0 ? 1 : 0; item.workingMinutes += row.workingMinutes || 0; item.overtimeMinutes += row.overtimeMinutes || 0; item.missingPunchOut += row.checkIn && !row.checkOut ? 1 : 0; daily.set(day, item);
    const branch = row.branchId || "UNASSIGNED";
    const branchItem = byBranch.get(branch) || { branchId: row.branchId || null, branchName: row.branch?.name || "Unassigned", records: 0, late: 0, workingMinutes: 0, overtimeMinutes: 0 };
    branchItem.records += 1; branchItem.late += row.status === "LATE" || row.lateMinutes > 0 ? 1 : 0; branchItem.workingMinutes += row.workingMinutes || 0; branchItem.overtimeMinutes += row.overtimeMinutes || 0; byBranch.set(branch, branchItem);
    const metric = employeeMetrics.get(row.employeeId);
    if (!metric) continue;
    metric.attendanceRecords += 1;
    metric.statuses[row.status] = (metric.statuses[row.status] || 0) + 1;
    if (["PRESENT", "LATE", "HALF_DAY", "SHORT_HOURS", "WORK_FROM_HOME"].includes(row.status)) metric.attendedDays += row.status === "HALF_DAY" ? 0.5 : 1;
    metric.lateRecords += row.status === "LATE" || row.lateMinutes > 0 ? 1 : 0;
    metric.missingPunchOut += row.checkIn && !row.checkOut ? 1 : 0;
    metric.workingMinutes += row.workingMinutes || 0;
    metric.overtimeMinutes += row.overtimeMinutes || 0;
  }

  const employeeRows = [...employeeMetrics.values()].map((metric) => {
    const { employee, ...item } = metric;
    return {
      employeeId: employee.id,
      employeeCode: employee.employeeCode,
      employeeName: `${employee.firstName} ${employee.lastName || ""}`.trim(),
      designation: employee.designation,
      departmentId: employee.departmentId,
      departmentName: employee.department?.name || "Unassigned",
      branchId: employee.branchId,
      branchName: employee.branch?.name || "Unassigned",
      ...item,
      attendanceRate: percent(Math.min(item.attendedDays, item.expectedWorkDays), item.expectedWorkDays),
      lateRate: percent(item.lateRecords, item.attendanceRecords),
      punchOutCompletionRate: percent(item.attendanceRecords - item.missingPunchOut, item.attendanceRecords),
    };
  });
  const approvedLeaveRequests = leaves.length;
  const lateRecords = rows.filter((row) => row.status === "LATE" || row.lateMinutes > 0).length;
  const missingPunchOut = rows.filter((row) => row.checkIn && !row.checkOut).length;
  const employeesWithAttendanceRate = employeeRows.filter((row) => row.attendanceRate !== null);
  const totals = {
    employees: employees.length,
    attendanceRecords: rows.length,
    approvedLeaveRequests,
    lateRecords,
    lateRate: percent(lateRecords, rows.length),
    missingPunchOut,
    punchOutCompletionRate: percent(rows.length - missingPunchOut, rows.length),
    workingMinutes: rows.reduce((sum, row) => sum + (row.workingMinutes || 0), 0),
    overtimeMinutes: rows.reduce((sum, row) => sum + (row.overtimeMinutes || 0), 0),
    averageAttendanceRate: employeesWithAttendanceRate.length ? Math.round((employeesWithAttendanceRate.reduce((sum, row) => sum + row.attendanceRate, 0) / employeesWithAttendanceRate.length) * 10) / 10 : null,
  };
  return { scope: user.role === "MANAGER" ? "department" : "organization", range: { from: dayKey(from), to: dayKey(to) }, totals, byStatus, daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)), byBranch: [...byBranch.values()].sort((a, b) => a.branchName.localeCompare(b.branchName)), employees: employeeRows };
}

module.exports = { attendanceAnalytics };

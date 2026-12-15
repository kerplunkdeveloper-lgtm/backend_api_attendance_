const prisma = require("../config/database");
const { WORKING_STATUSES } = require("../utils/employeeStatus");
const { getOrgDateOnly, getOrgTimezone } = require("./attendance.service");

// Company and platform admins are account owners, not workforce members.
// They must not appear in attendance logs, daily reports, or monthly reports.
const workforceUserFilter = { role: { notIn: ["SUPER_ADMIN", "COMPANY_ADMIN"] } };

class ReportService {
  /**
   * Daily Attendance Report
   */
  async getDailyReport(organizationId, targetDate = new Date()) {
    const dateOnly = await getOrgDateOnly(organizationId, new Date(targetDate));

    const [allEmployees, attendances, approvedLeaves, org, holidays] = await Promise.all([
      prisma.employee.findMany({
        where: { organizationId, status: { in: WORKING_STATUSES }, user: workforceUserFilter },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          department: { select: { id: true, name: true } },
          branch: { select: { id: true, name: true } },
          shift: { select: { id: true, name: true, startTime: true, endTime: true } },
        },
      }),
      prisma.attendance.findMany({
        where: { organizationId, date: dateOnly, employee: { user: workforceUserFilter } },
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              department: { select: { id: true, name: true } },
            },
          },
          branch: { select: { id: true, name: true } },
          shift: { select: { id: true, name: true } },
        },
      }),
      prisma.leaveRequest.findMany({
        where: {
          organizationId,
          status: "APPROVED",
          startDate: { lte: dateOnly },
          endDate: { gte: dateOnly },
        },
        select: {
          employeeId: true,
          reason: true,
          leaveType: { select: { name: true, code: true } },
        },
      }),
      prisma.organization.findUnique({
        where: { id: organizationId },
        select: { name: true, logoUrl: true },
      }),
      prisma.holiday.findMany({
        where: { organizationId, date: dateOnly, isOptional: false },
        select: { name: true, branchId: true },
      }),
    ]);

    // A company-wide holiday (no branch) or one for the employee's own branch.
    const holidayFor = (emp) => holidays.find((h) => !h.branchId || h.branchId === emp.branch?.id);

    const attendanceMap = new Map(attendances.map((a) => [a.employeeId, a]));
    const leaveMap = new Map(approvedLeaves.map((l) => [l.employeeId, l]));

    let present = 0;
    let late = 0;
    let halfDay = 0;
    let shortHours = 0;
    let onLeave = 0;
    let wfh = 0;
    let absent = 0;
    let holidayCount = 0;
    let weekOff = 0;

    const fullRecords = allEmployees.map((emp) => {
      const att = attendanceMap.get(emp.id);
      if (att) {
        if (att.status === "PRESENT") present++;
        else if (att.status === "LATE") late++;
        else if (att.status === "HALF_DAY") halfDay++;
        else if (att.status === "SHORT_HOURS") shortHours++;
        else if (att.status === "WORK_FROM_HOME") wfh++;
        else if (att.status === "ON_LEAVE") onLeave++;
        else if (att.status === "ABSENT") absent++;
        else if (att.status === "HOLIDAY") holidayCount++;
        else if (att.status === "WEEK_OFF") weekOff++;

        return {
          id: att.id,
          date: att.date,
          employeeId: emp.id,
          employee: att.employee || emp,
          branch: att.branch || emp.branch,
          employeeBranch: emp.branch,
          shift: att.shift || emp.shift,
          checkIn: att.checkIn,
          checkOut: att.checkOut,
          workHours: att.workHours || (att.workingMinutes ? att.workingMinutes / 60 : 0),
          workingMinutes: att.workingMinutes || 0,
          breakMinutes: att.breakMinutes || 0,
          lunchMinutes: att.lunchMinutes || 0,
          lateMinutes: att.lateMinutes || 0,
          status: att.status,
          wfhNote: att.wfhNote,
        };
      }

      const leave = leaveMap.get(emp.id);
      if (leave) {
        onLeave++;
        return {
          id: `leave-${emp.id}`,
          date: dateOnly,
          employeeId: emp.id,
          employee: emp,
          branch: emp.branch,
          employeeBranch: emp.branch,
          shift: emp.shift,
          checkIn: null,
          checkOut: null,
          workHours: 0,
          workingMinutes: 0,
          breakMinutes: 0,
          lunchMinutes: 0,
          lateMinutes: 0,
          status: "ON_LEAVE",
          wfhNote: leave.leaveType?.name
            ? `Approved Leave (${leave.leaveType.name})`
            : "Approved Leave",
        };
      }

      // Nobody is absent on a holiday: they were not expected to work.
      const holiday = holidayFor(emp);
      if (holiday) {
        holidayCount++;
        return {
          id: `holiday-${emp.id}`,
          date: dateOnly,
          employeeId: emp.id,
          employee: emp,
          branch: emp.branch,
          employeeBranch: emp.branch,
          shift: emp.shift,
          checkIn: null,
          checkOut: null,
          workHours: 0,
          workingMinutes: 0,
          breakMinutes: 0,
          lunchMinutes: 0,
          lateMinutes: 0,
          status: "HOLIDAY",
          wfhNote: holiday.name ? `Holiday (${holiday.name})` : "Holiday",
        };
      }

      absent++;
      return {
        id: `absent-${emp.id}`,
        date: dateOnly,
        employeeId: emp.id,
        employee: emp,
        branch: emp.branch,
        employeeBranch: emp.branch,
        shift: emp.shift,
        checkIn: null,
        checkOut: null,
        workHours: 0,
        workingMinutes: 0,
        breakMinutes: 0,
        lunchMinutes: 0,
        lateMinutes: 0,
        status: "ABSENT",
        wfhNote: "Unexcused Absence / Missed Punch",
      };
    });

    const totalEmployees = allEmployees.length;

    return {
      success: true,
      organizationName: org?.name || "Clocked Workforce",
      organizationLogoUrl: org?.logoUrl || null,
      date: dateOnly.toISOString().split("T")[0],
      summary: {
        totalEmployees,
        present,
        late,
        halfDay,
      shortHours,
        wfh,
        onLeave,
        absent,
        holiday: holidayCount,
        weekOff,
        attendanceRate: totalEmployees > 0 ? Math.round(((present + late + wfh) / totalEmployees) * 100) : 0,
      },
      records: fullRecords,
      attendances: fullRecords,
    };
  }

  /**
   * Monthly Attendance Summary Report by Employee
   */
  /** Who ran over their break or lunch allowance in a month, worst first. */
  async getPauseOverrunReport(organizationId, month, year) {
    const m = Number(month);
    const y = Number(year);
    if (!Number.isInteger(m) || m < 1 || m > 12 || !Number.isInteger(y) || y < 2000 || y > 2200) {
      const error = new Error("A valid month and year are required");
      error.statusCode = 400;
      throw error;
    }
    const [timezone, policy, rows] = await Promise.all([
      getOrgTimezone(organizationId),
      prisma.attendancePolicy.findUnique({
        where: { organizationId },
        select: { breakGraceMinutes: true, lunchGraceMinutes: true },
      }),
      prisma.attendance.findMany({
        where: {
          organizationId,
          date: { gte: new Date(Date.UTC(y, m - 1, 1)), lt: new Date(Date.UTC(y, m, 1)) },
          OR: [{ breakMinutes: { gt: 0 } }, { lunchMinutes: { gt: 0 } }],
        },
        select: {
          employeeId: true,
          date: true,
          branchId: true,
          breakMinutes: true,
          lunchMinutes: true,
          events: {
            where: { type: { in: ["BREAK_START", "BREAK_END", "LUNCH_START", "LUNCH_END"] } },
            select: { type: true, timestamp: true },
            orderBy: { timestamp: "asc" },
          },
          branch: { select: { id: true, name: true } },
          employee: { select: { firstName: true, lastName: true, employeeCode: true, branchId: true, branch: { select: { id: true, name: true } } } },
          shift: { select: { breakMinutes: true, lunchMinutes: true, breakIncluded: true, lunchIncluded: true } },
          corrections: { where: { status: "APPROVED" }, select: { requestedBreakMinutes: true, requestedLunchMinutes: true } },
        },
      }),
    ]);
    const breakGraceMinutes = Number(policy?.breakGraceMinutes || 0);
    const lunchGraceMinutes = Number(policy?.lunchGraceMinutes || 0);
    const byEmployee = new Map();
    for (const row of rows) {
      const over = (used, allowed, grace, included) => (included === false || !(allowed > 0) ? 0 : Math.max(0, (used || 0) - allowed - grace));
      const extraBreak = over(row.breakMinutes, row.shift?.breakMinutes, breakGraceMinutes, row.shift?.breakIncluded);
      const extraLunch = over(row.lunchMinutes, row.shift?.lunchMinutes, lunchGraceMinutes, row.shift?.lunchIncluded);
      if (!extraBreak && !extraLunch) continue;
      const open = { BREAK: null, LUNCH: null };
      const pauses = [];
      for (const event of row.events || []) {
        const kind = event.type.startsWith("BREAK_") ? "BREAK" : "LUNCH";
        if (event.type.endsWith("_START")) {
          open[kind] = event.timestamp;
        } else if (open[kind]) {
          const startTime = open[kind];
          const endTime = event.timestamp;
          pauses.push({
            type: kind,
            startTime,
            endTime,
            durationMinutes: Math.max(0, Math.floor((new Date(endTime).getTime() - new Date(startTime).getTime()) / 60000)),
          });
          open[kind] = null;
        }
      }
      for (const kind of ["BREAK", "LUNCH"]) {
        if (open[kind]) pauses.push({ type: kind, startTime: open[kind], endTime: null, durationMinutes: null });
      }
      // Approved total-minute corrections do not invent or rewrite punch timestamps.
      // Show any reconciled minutes alongside the original event history.
      for (const [kind, total] of [["BREAK", Number(row.breakMinutes || 0)], ["LUNCH", Number(row.lunchMinutes || 0)]]) {
        const field = kind === "BREAK" ? "requestedBreakMinutes" : "requestedLunchMinutes";
        if (!row.corrections?.some((correction) => correction[field] != null)) continue;
        const recorded = pauses.filter((pause) => pause.type === kind).reduce((sum, pause) => sum + Number(pause.durationMinutes || 0), 0);
        const correctedMinutes = total - recorded;
        if (correctedMinutes !== 0) pauses.push({ type: kind, startTime: null, endTime: null, durationMinutes: correctedMinutes, corrected: true });
      }
      const attendanceBranch = row.branch || row.employee.branch;
      const item = byEmployee.get(row.employeeId) || {
        employeeId: row.employeeId,
        name: `${row.employee.firstName} ${row.employee.lastName || ""}`.trim(),
        employeeCode: row.employee.employeeCode,
        days: 0,
        extraBreakMinutes: 0,
        extraLunchMinutes: 0,
        overDays: [],
      };
      item.days += 1;
      item.extraBreakMinutes += extraBreak;
      item.extraLunchMinutes += extraLunch;
      item.overDays.push({
        date: row.date.toISOString().slice(0, 10),
        branchId: row.branchId || row.employee.branchId || attendanceBranch?.id || null,
        branchName: attendanceBranch?.name || "No branch",
        breakMinutes: row.breakMinutes || 0,
        breakAllowanceMinutes: row.shift?.breakIncluded === false ? 0 : row.shift?.breakMinutes || 0,
        breakGraceMinutes,
        extraBreakMinutes: extraBreak,
        lunchMinutes: row.lunchMinutes || 0,
        lunchAllowanceMinutes: row.shift?.lunchIncluded === false ? 0 : row.shift?.lunchMinutes || 0,
        lunchGraceMinutes,
        extraLunchMinutes: extraLunch,
        pauses,
      });
      byEmployee.set(row.employeeId, item);
    }
    const data = [...byEmployee.values()].sort((a, b) => (b.extraBreakMinutes + b.extraLunchMinutes) - (a.extraBreakMinutes + a.extraLunchMinutes));
    return { success: true, month: m, year: y, timezone, breakGraceMinutes, lunchGraceMinutes, data };
  }

  async getMonthlyReport(organizationId, month, year) {
    const m = parseInt(month) || new Date().getMonth() + 1;
    const y = parseInt(year) || new Date().getFullYear();

    const startDate = new Date(Date.UTC(y, m - 1, 1));
    const endDate = new Date(Date.UTC(y, m, 0));
    const daysInMonth = endDate.getUTCDate();

    const [employees, attendances, leaves, org] = await Promise.all([
      prisma.employee.findMany({
        where: { organizationId, status: { in: WORKING_STATUSES }, user: workforceUserFilter },
        include: {
          department: { select: { name: true } },
          branch: { select: { name: true } },
          shift: { select: { name: true } },
        },
      }),
      prisma.attendance.findMany({
        where: {
          organizationId,
          date: { gte: startDate, lte: endDate },
          employee: { user: workforceUserFilter },
        },
      }),
      prisma.leaveRequest.findMany({
        where: {
          organizationId,
          status: "APPROVED",
          startDate: { lte: endDate },
          endDate: { gte: startDate },
        },
      }),
      prisma.organization.findUnique({
        where: { id: organizationId },
        select: { name: true, logoUrl: true },
      }),
    ]);

    const report = employees.map((emp) => {
      const empAttendances = attendances.filter((a) => a.employeeId === emp.id);

      let presentDays = 0;
      let lateDays = 0;
      let halfDays = 0;
      let shortHoursDays = 0;
      let wfhDays = 0;
      let totalOvertimeMinutes = 0;
      let totalWorkingMinutes = 0;

      empAttendances.forEach((att) => {
        if (att.status === "PRESENT") presentDays++;
        if (att.status === "WORK_FROM_HOME") {
          presentDays++;
          wfhDays++;
        }
        if (att.status === "LATE") {
          presentDays++;
          lateDays++;
        }
        if (att.status === "HALF_DAY") {
          presentDays += 0.5;
          halfDays++;
        }
        if (att.status === "SHORT_HOURS") {
          presentDays++;
          shortHoursDays++;
        }
        totalOvertimeMinutes += att.overtimeMinutes || 0;
        totalWorkingMinutes += att.workingMinutes || 0;
      });

      const empLeaves = leaves.filter((l) => l.employeeId === emp.id);
      const approvedLeaveDays = empLeaves.reduce((sum, l) => sum + Number(l.totalDays), 0);
      const absentDays = Math.max(0, 26 - Math.floor(presentDays) - Math.floor(approvedLeaveDays));

      return {
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        name: `${emp.firstName} ${emp.lastName || ""}`.trim(),
        department: emp.department?.name || "General",
        branch: emp.branch?.name || "HQ",
        branchId: emp.branchId || null,
        presentDays,
        lateDays,
        halfDays,
        wfhDays,
        approvedLeaveDays,
        absentDays,
        totalWorkingHours: (totalWorkingMinutes / 60).toFixed(1),
        shortHoursDays,
        overtimeHours: (totalOvertimeMinutes / 60).toFixed(1),
      };
    });

    return {
      success: true,
      organizationName: org?.name || "Clocked Workforce",
      organizationLogoUrl: org?.logoUrl || null,
      month: m,
      year: y,
      totalEmployees: employees.length,
      daysInMonth,
      standardWorkingDays: 26,
      report,
    };
  }
}

module.exports = new ReportService();

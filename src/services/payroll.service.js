const prisma = require("../config/database");
const { emailLogoUrl, emailAvatarUrl } = require("../utils/emailAssets");
const notificationDelivery = require("./notification-delivery.service");
const { WORKING_STATUSES } = require("../utils/employeeStatus");
const { getOrgDateOnly } = require("./attendance.service");
const policyService = require("./policy.service");
const { getPayrollPeriod, resolveDayBasis, parseWorkingDays, classifyPayrollDays, computePermissionDeduction, buildCompanyLeaveMap, toIsoKey, round2 } = require("../utils/payrollCycle");
const emailService = require("./email.service");
const whatsappService = require("./whatsapp.service");
const money = require("../utils/money");
const statutoryService = require("./statutory.service");
const { normalizeSplit, buildSalaryBreakdown } = require("../utils/salarySplit");
const { getScheduledDurationMinutes } = require("../utils/shiftCalculator");
const { calculatePauseDeduction, applyPauseDailyCap } = require("../utils/pauseDeduction");
const { resolveStoredAssetUrl } = require("./payslip-template.service");

const buildOvertimeTotals = ({ regularOvertimeMinutes, weeklyOffWorkMinutes, countWeeklyOffAsOvertime }) => {
  const overtimeMinutes = Number(regularOvertimeMinutes || 0)
    + (countWeeklyOffAsOvertime ? Number(weeklyOffWorkMinutes || 0) : 0);
  return { overtimeMinutes, overtimeHours: round2(overtimeMinutes / 60) };
};

// Payroll preview must remain usable while an additive payroll migration is
// being rolled out. Prisma reports both a missing table and a missing column
// as schema errors; those optional features should contribute zero rather than
// turning the whole organization's preview into HTTP 500.
const isMissingSchemaObject = (error) =>
  error?.code === "P2021" || error?.code === "P2022";

const safeOptionalFindMany = async (model, args, fallbackArgs = null) => {
  if (!model?.findMany) return [];
  try {
    return await model.findMany(args);
  } catch (error) {
    if (!isMissingSchemaObject(error)) throw error;
    if (!fallbackArgs) return [];
    try {
      return await model.findMany(fallbackArgs);
    } catch (fallbackError) {
      if (!isMissingSchemaObject(fallbackError)) throw fallbackError;
      return [];
    }
  }
};

const safeOptionalFindUnique = async (model, args) => {
  if (!model?.findUnique) return null;
  try {
    return await model.findUnique(args);
  } catch (error) {
    if (isMissingSchemaObject(error)) return null;
    throw error;
  }
};

const markTravelAllowancesPaid = async (organizationId, payslipIds, actorId) => {
  if (!payslipIds.length || !prisma.travelAllowanceRequest?.findMany) return 0;
  const requests = await prisma.travelAllowanceRequest.findMany({
    where: { organizationId, payslipId: { in: payslipIds }, status: "APPROVED" },
    select: { id: true },
  });
  if (!requests.length) return 0;
  const paidAt = new Date();
  return prisma.$transaction(async (tx) => {
    const changed = await tx.travelAllowanceRequest.updateMany({
      where: { organizationId, id: { in: requests.map((row) => row.id) }, status: "APPROVED", payslipId: { in: payslipIds } },
      data: { status: "PAID", paidAt },
    });
    if (changed.count && tx.travelAllowanceReview?.createMany) {
      await tx.travelAllowanceReview.createMany({
        data: requests.slice(0, changed.count).map((row) => ({ requestId: row.id, actorId: actorId || "SYSTEM", action: "PAID", note: "Included in a disbursed payslip" })),
      });
    }
    return changed.count;
  });
};

/** Mask a bank account so only the last 4 digits are shown on payslips. */
const maskAccount = (value) => {
  const digits = String(value).replace(/\s+/g, "");
  if (!digits) return null;
  if (digits.length <= 4) return "••••";
  return `${"•".repeat(Math.max(4, digits.length - 4))}${digits.slice(-4)}`;
};

/** Statuses after which a payslip's numbers are final and must not be recomputed. */
const LOCKED_PAYSLIP_STATUSES = ["APPROVED", "DISBURSED"];

/** Allowed payslip status transitions. Disbursed is terminal. */
const STATUS_TRANSITIONS = {
  DRAFT: ["PENDING_APPROVAL", "ON_HOLD", "APPROVED", "REJECTED"],
  PENDING_APPROVAL: ["APPROVED", "REJECTED", "DRAFT", "ON_HOLD"],
  ON_HOLD: ["PENDING_APPROVAL", "APPROVED", "REJECTED"],
  APPROVED: ["DISBURSED", "REJECTED"],
  REJECTED: ["DRAFT", "PENDING_APPROVAL"],
  DISBURSED: [],
};

/** Normalise a Date to a YYYY-MM-DD key for set membership tests. */
const toDateKey = (date) => new Date(date).toISOString().slice(0, 10);

function monthlyBasicForSlip(row, structure, dateOfJoining = null) {
  if (row.configuredBaseSalary != null) return Number(row.configuredBaseSalary);
  // Legacy slip: proration only applies in the joining cycle, and loss of pay
  // is a deduction, not a cut to basic. So when the employee joined before
  // this cycle began, the stored basic IS the monthly basic.
  if (dateOfJoining && row.baseSalary != null) {
    const cycleStart = row.periodStart
      ? new Date(row.periodStart)
      : new Date(Date.UTC(row.year, row.month - 2, 1));
    if (new Date(dateOfJoining) < cycleStart) return Number(row.baseSalary);
  }
  if (structure?.baseSalary == null || structure.updatedAt > row.createdAt) return null;
  return Number(structure.baseSalary);
}

/**
 * Payroll must never create an earning or loss-of-pay day before the employee
 * actually joined. A null joining date is retained for legacy employees whose
 * profile predates the joining-date field.
 */
const periodFromJoiningDate = (period, dateOfJoining) => {
  if (!dateOfJoining) return period;

  const joining = new Date(dateOfJoining);
  const joiningDay = Date.UTC(
    joining.getUTCFullYear(),
    joining.getUTCMonth(),
    joining.getUTCDate(),
  );

  if (joiningDay > period.end.getTime()) return null;
  if (joiningDay <= period.start.getTime()) return period;

  const start = new Date(joiningDay);
  return {
    ...period,
    start,
    days: Math.round((period.end.getTime() - joiningDay) / 86400000) + 1,
  };
};

const payrollEmployeeWhere = (organizationId, period) => ({
  organizationId,
  status: { in: WORKING_STATUSES },
  OR: [
    { dateOfJoining: null },
    { dateOfJoining: { lte: period.end } },
  ],
});

const productiveMinutesForShift = (shift) => {
  if (!shift) return 480;
  const configuredTotal = Number(shift.totalWorkingMinutes);
  const scheduledMinutes = Number.isFinite(configuredTotal) && configuredTotal > 0
    ? configuredTotal
    : getScheduledDurationMinutes(shift.startTime, shift.endTime);
  const breakMinutes = shift.breakIncluded === false ? 0 : Math.max(0, Number(shift.breakMinutes) || 0);
  const lunchMinutes = shift.lunchIncluded === false ? 0 : Math.max(0, Number(shift.lunchMinutes) || 0);
  return Math.max(1, scheduledMinutes - breakMinutes - lunchMinutes);
};

const { payFractionFor, policyForDate } = require("../utils/shortHoursPolicy");
const policyDateKey = (value) => value instanceof Date
  ? toIsoKey(value)
  : value ? String(value).slice(0, 10) : null;

// Payslip fields behind each earnings/deductions line, used to add year-to-date (YTD) figures.
const EARNING_YTD_FIELDS = { "Earned Basic (before deductions)": "baseSalary", "House Rent Allowance (HRA)": "hra", "Transport Allowance": "transport", "Special Allowance": "special", "Other Allowance": "otherAllowance", "Weekly-off Work Pay": "weeklyOffWorkPay", "Location-based Travel Allowance": "travelAllowance", "Approved Expense Reimbursements": "reimbursements" };
const DEDUCTION_YTD_FIELDS = { "Late Arrival Deduction": "lateDeduction", "Short Working Hours Deduction": "hoursShortfallDeduction", "Permission / Excess Hours Deduction": "permissionDeduction", "Extra Break Deduction": "breakDeduction", "Extra Lunch Deduction": "lunchDeduction", "Provident Fund (PF)": "pfDeduction", "Employee State Insurance (ESI)": "esiDeduction", "Professional Tax (PT)": "ptDeduction", "Tax Deducted at Source (TDS)": "tdsDeduction", "Loan / Advance Recovery": "loanRecovery" };
const ytdFieldFor = (line, map, prefixes) => map[line.label] || Object.entries(prefixes).find(([prefix]) => String(line.label).startsWith(prefix))?.[1] || null;
const YTD_SELECT = { month: true, year: true, status: true, baseSalary: true, hra: true, transport: true, special: true, otherAllowance: true, overtimePay: true, weeklyOffWorkPay: true, travelAllowance: true, reimbursements: true, unpaidLeaveDeduction: true, lateDeduction: true, hoursShortfallDeduction: true, permissionDeduction: true, breakDeduction: true, lunchDeduction: true, pfDeduction: true, esiDeduction: true, ptDeduction: true, tdsDeduction: true, loanRecovery: true, grossSalary: true, allowancesTotal: true, deductionsTotal: true, netSalary: true };

/** A tenant-visible, auditable day ledger used by payroll preview and payslips. */
const buildDailyPayrollLedger = ({ period, asOf, workingDays, holidayKeys, holidayByKey = new Map(), attendanceByKey, approvedOvertimeByKey, approvedDayOffWorkKeys = new Set(), attendanceOvertimeAllowed = true, permissionMinutesByKey = new Map(), unpaidLeaveKeys, halfDayLeaveByKey = new Map(), companyLeaveByKey, todayKey, dailyRate, hourlyRate, requiredProductiveMinutes = 480, overtimeMultiplier, weeklyOffWorkMultiplier = 1, weeklyOffWorkCountsAsOvertime = false, lateComingRules, maxLatesBeforeDeduction, lateDeductionPercent, pausePolicy = {}, allowedBreakMinutes = 0, allowedLunchMinutes = 0, pauseHourlyRate = hourlyRate, halfDaySalaryMode = "HALF_DAY_RATE", halfDayThresholdMinutes = 240, shortHoursPolicies = [] }) => {
  const rows = [];
  let lateCount = 0;
  const lateRules = (lateComingRules || []).filter((rule) => rule.isActive && Number(rule.lateDays) > 0 && Number(rule.lopDays) > 0);

  for (let t = period.start.getTime(); t <= Math.min(period.end.getTime(), new Date(asOf).getTime()); t += 24 * 60 * 60 * 1000) {
    const date = new Date(t);
    const dateKey = toIsoKey(date);
    const attendance = attendanceByKey.get(dateKey);
    const workingDay = workingDays.has(date.getUTCDay());
    const hasWorkedAttendance = ["PRESENT", "WORK_FROM_HOME", "SHORT_HOURS", "LATE", "HALF_DAY"].includes(attendance?.status);
    const companyLeave = companyLeaveByKey.get(dateKey);
    const holiday = holidayKeys.has(dateKey) || attendance?.status === "HOLIDAY";
    const weekOff = !holiday && !companyLeave && (attendance?.status === "WEEK_OFF" || !workingDay);
    let category = "ABSENT";
    let lopDays = 0;
    let note = "No attendance recorded";
    // True while today's (or the working half's) pay is still waiting for a punch.
    let awaitingPunch = false;
    let halfLeaveWorked = false;

    if (weekOff) { category = "WEEK_OFF"; lopDays = 0; note = "Weekly off"; }
    else if (companyLeave && !hasWorkedAttendance) {
      const paid = Boolean(companyLeave.isPaid);
      category = paid ? "COMPANY_LEAVE_PAID" : "COMPANY_LEAVE_UNPAID";
      lopDays = paid ? 0 : 1;
      note = (companyLeave.titles || []).join(", ") || (paid ? "Paid company leave" : "Unpaid company leave");
    }
    else if (holiday) { category = "HOLIDAY"; lopDays = 0; note = holidayByKey.get(dateKey)?.name || "Paid company holiday"; }
    else if (halfDayLeaveByKey.has(dateKey)) {
      if (halfDayLeaveByKey.get(dateKey)) { category = "PAID_HALF_DAY_LEAVE"; note = "Approved paid half-day leave"; }
      else { category = "UNPAID_HALF_DAY_LEAVE"; lopDays = 0.5; note = "Approved unpaid half-day leave"; }
      // The leave covers only one half. The other half is paid only if worked.
      halfLeaveWorked = hasWorkedAttendance;
      if (!halfLeaveWorked && dateKey === todayKey) { awaitingPunch = true; note += "; other half not punched yet"; }
      else if (!halfLeaveWorked) { lopDays += 0.5; note += "; other half absent"; }
    }
    else if (attendance?.status === "PRESENT" || attendance?.status === "WORK_FROM_HOME" || attendance?.status === "SHORT_HOURS") { category = attendance.status; note = attendance.status === "SHORT_HOURS" ? "Short working hours" : "Present"; }
    else if (attendance?.status === "LATE") { category = "LATE"; note = `${Number(attendance.lateMinutes || 0)} late minutes`; }
    else if (attendance?.status === "HALF_DAY") { category = "HALF_DAY"; lopDays = 0.5; note = "Half day attendance"; }
    else if (attendance?.status === "ON_LEAVE") {
      if (unpaidLeaveKeys.has(dateKey)) { category = "UNPAID_LEAVE"; lopDays = 1; note = "Approved unpaid leave"; }
      else { category = "PAID_LEAVE"; note = "Approved paid leave"; }
    } else if (!attendance && dateKey === todayKey) {
      category = "OPEN"; lopDays = 0; note = "Today is still in progress"; awaitingPunch = true;
    } else {
      lopDays = 1;
      if (attendance?.missingPunchOut) note = "Punched in but did not punch out";
    }

    // Attendance status can be stale when a punch is corrected after the
    // original checkout. Reconcile SHORT_HOURS against the stored worked
    // minutes so a completed 8-hour day is never shown as short-hours.
    const recordedWorkingMinutes = Number(attendance?.workingMinutes || 0);
    if (category === "SHORT_HOURS" && recordedWorkingMinutes >= requiredProductiveMinutes) {
      category = Number(attendance?.lateMinutes || 0) > 0 ? "LATE" : "PRESENT";
      note = category === "LATE" ? `${Number(attendance?.lateMinutes || 0)} late minutes` : "Present";
    }

    const isLate = category === "LATE";
    let lateDeductionDays = 0;
    let lateDeduction = 0;
    if (isLate) {
      lateCount += 1;
      const previousLateCount = lateCount - 1;
      if (lateRules.length) {
        const before = lateRules.reduce((sum, rule) => sum + Math.floor(previousLateCount / Number(rule.lateDays)) * Number(rule.lopDays), 0);
        const after = lateRules.reduce((sum, rule) => sum + Math.floor(lateCount / Number(rule.lateDays)) * Number(rule.lopDays), 0);
        lateDeductionDays = Math.max(0, after - before);
        lateDeduction = dailyRate * lateDeductionDays;
      } else if (lateCount > Number(maxLatesBeforeDeduction || 0)) {
        lateDeduction = dailyRate * Number(lateDeductionPercent || 0);
      }
    }

    // Pay for the hours actually worked, as a share of the shift target.
    const proRataHalfDayDeduction = round2(Number(dailyRate || 0) * Math.max(0, 1 - Math.min(recordedWorkingMinutes, requiredProductiveMinutes) / requiredProductiveMinutes));
    const flatHalfDayDeduction = round2(Number(dailyRate || 0) * 0.5);
    // A HALF_DAY row is set by HR/admin and normally pays the flat 50%. But when the
    // employee did punch in and out and worked less than the half-day threshold, the
    // flat rate would pay more than the hours worked, so pay the hours worked instead.
    // A half day recorded with no punches keeps the flat 50% (no hours to go by).
    const workedBelowHalfDay = Boolean(attendance?.checkIn && attendance?.checkOut)
      && recordedWorkingMinutes < Number(halfDayThresholdMinutes || 0);
    const halfDayDeduction = category === "HALF_DAY"
      ? halfDaySalaryMode === "PRO_RATA_HOURS"
        ? proRataHalfDayDeduction
        : workedBelowHalfDay
          ? Math.max(flatHalfDayDeduction, proRataHalfDayDeduction)
          : flatHalfDayDeduction
      : 0;
    const lopDeduction = category === "HALF_DAY" ? halfDayDeduction : dailyRate * lopDays;
    const approvedSessionMinutes = Number(approvedOvertimeByKey?.get(dateKey) || 0);
    const approvedDayOffWork = approvedDayOffWorkKeys.has(dateKey) && Boolean(attendance?.checkIn && attendance?.checkOut);
    // When overtime approval is required, raw extra attendance time is not
    // payable by itself. An approved full-day day-off request is also valid OT
    // authorization for the actual hours punched on that weekly off/holiday.
    const regularOvertimeMinutes = ((attendanceOvertimeAllowed || approvedDayOffWork) && !weekOff ? Number(attendance?.overtimeMinutes || 0) : 0) + approvedSessionMinutes;
    // Pay week-off work only after checkout closes the punch and the final
    // productive minutes (including pauses) are known.
    const weeklyOffWorkMinutes = weekOff && approvedDayOffWork && attendance?.checkIn && attendance?.checkOut ? recordedWorkingMinutes : 0;
    const overtimeMinutes = regularOvertimeMinutes + (weeklyOffWorkCountsAsOvertime ? weeklyOffWorkMinutes : 0);
    const overtimePay = round2((overtimeMinutes / 60) * Number(hourlyRate || 0) * Number(overtimeMultiplier || 1.5));
    const weeklyOffWorkPay = weeklyOffWorkCountsAsOvertime
      ? 0
      : round2((weeklyOffWorkMinutes / 60) * Number(hourlyRate || 0) * Number(weeklyOffWorkMultiplier || 1));
    // On a half-day leave only the working half has an hours target, so the
    // leave half is never charged again as short hours. A half day marked
    // without punches has no hours to measure.
    // A weekly off or holiday is already paid and has no hours target, so
    // punching on it (with or without a punch-out) never reduces that pay.
    const paidOffDay = category === "WEEK_OFF" || category === "HOLIDAY";
    const isWorkedDay = paidOffDay ? false : halfDayLeaveByKey.has(dateKey)
      ? halfLeaveWorked && Boolean(attendance?.checkIn) && attendance.status !== "HALF_DAY"
      : ["PRESENT", "LATE", "WORK_FROM_HOME", "SHORT_HOURS"].includes(attendance?.status);
    const dayTargetMinutes = halfDayLeaveByKey.has(dateKey) ? requiredProductiveMinutes / 2 : requiredProductiveMinutes;
    const workingMinutes = Number(attendance?.workingMinutes || 0);
    // Approved permission is an authorised absence during the shift, so it
    // reduces the productive minutes expected for that day. This prevents an
    // approved evening permission from becoming a salary shortfall.
    const approvedPermissionMinutes = Math.min(dayTargetMinutes, Number(permissionMinutesByKey.get(dateKey) || 0));
    const adjustedRequiredProductiveMinutes = Math.max(0, dayTargetMinutes - approvedPermissionMinutes);
    // Only a completed attendance record is eligible. This avoids charging a
    // live/open session whose final pause duration is not known yet.
    const pauseClosed = Boolean(attendance?.checkIn && attendance?.checkOut);
    const rawShortfallMinutes = isWorkedDay
      ? Math.max(0, adjustedRequiredProductiveMinutes - workingMinutes)
      : 0;
    // When a pause deduction is enabled, remove the pause-over-allowance part
    // from generic short-hours deduction. Otherwise the same minutes would be
    // charged once as short hours and again as break/lunch deduction.
    // Use the setting captured on each attendance record. Applying today's
    // policy to older days would retroactively change their deductions. Older
    // records without a snapshot are treated as having no pause deduction.
    const pauseStartDate = policyDateKey(pausePolicy.pauseDeductionStartDate);
    const pauseEndDate = policyDateKey(pausePolicy.pauseDeductionEndDate);
    const pauseDeductionDateIsActive = (!pauseStartDate || dateKey >= pauseStartDate)
      && (!pauseEndDate || dateKey <= pauseEndDate);
    const breakDeductionEnabledForDay = pauseDeductionDateIsActive && attendance?.breakDeductionEnabledSnapshot === true;
    const lunchDeductionEnabledForDay = pauseDeductionDateIsActive && attendance?.lunchDeductionEnabledSnapshot === true;
    const pauseMinutesHandledSeparately = pauseClosed
      ? (breakDeductionEnabledForDay ? Math.max(0, Number(attendance?.breakMinutes || 0) - Number(allowedBreakMinutes || 0)) : 0)
        + (lunchDeductionEnabledForDay ? Math.max(0, Number(attendance?.lunchMinutes || 0) - Number(allowedLunchMinutes || 0)) : 0)
      : 0;
    const shortfallMinutes = Math.max(0, rawShortfallMinutes - pauseMinutesHandledSeparately);
    let hoursShortfallDeduction = round2((shortfallMinutes / requiredProductiveMinutes) * Number(dailyRate || 0));
    // Tiered short-hours policy (for example 8h full, 4h half, below 4h no pay) replaces the pro-rata
    // charge on completed worked days inside its effective dates. Minutes already covered by an approved
    // permission or charged as break/lunch deduction are credited so nothing is charged twice.
    const shortHoursPolicy = isWorkedDay && pauseClosed && !halfDayLeaveByKey.has(dateKey) ? policyForDate(shortHoursPolicies, dateKey) : null;
    let shortHoursPayPercent = null;
    if (shortHoursPolicy) {
      const creditedMinutes = workingMinutes + approvedPermissionMinutes + pauseMinutesHandledSeparately;
      const fraction = payFractionFor(creditedMinutes, requiredProductiveMinutes, shortHoursPolicy.tiers);
      shortHoursPayPercent = Math.round(fraction * 10000) / 100;
      hoursShortfallDeduction = round2(Number(dailyRate || 0) * (1 - fraction));
    }
    const breakPause = calculatePauseDeduction({
      enabled: pauseClosed && breakDeductionEnabledForDay,
      actualMinutes: attendance?.breakMinutes,
      allowedMinutes: allowedBreakMinutes,
      graceMinutes: pausePolicy.breakGraceMinutes,
      method: pausePolicy.breakDeductionMethod,
      fixedPerMinute: pausePolicy.breakFixedPerMinute,
      hourlyRate: pauseHourlyRate,
      dailyRate,
    });
    const lunchPause = calculatePauseDeduction({
      enabled: pauseClosed && lunchDeductionEnabledForDay,
      actualMinutes: attendance?.lunchMinutes,
      allowedMinutes: allowedLunchMinutes,
      graceMinutes: pausePolicy.lunchGraceMinutes,
      method: pausePolicy.lunchDeductionMethod,
      fixedPerMinute: pausePolicy.lunchFixedPerMinute,
      hourlyRate: pauseHourlyRate,
      dailyRate,
    });
    const pauseDeduction = applyPauseDailyCap({
      breakAmount: breakPause.amount,
      lunchAmount: lunchPause.amount,
      cap: pausePolicy.maxPauseDeductionPerDay,
    });
    const unpunchedPay = awaitingPunch ? dailyRate * (category === "OPEN" ? 1 : 0.5) : 0;
    rows.push({
      date: dateKey,
      status: category,
      note,
      holidayName: category === "HOLIDAY" ? (holidayByKey.get(dateKey)?.name || null) : null,
      companyLeaveTitles: category.startsWith("COMPANY_LEAVE") ? (companyLeaveByKey.get(dateKey)?.titles || []) : [],
      punchIn: attendance?.checkIn || null,
      punchOut: attendance?.checkOut || null,
      workingMinutes,
      totalAttendanceMinutes: workingMinutes + Number(attendance?.breakMinutes || 0) + Number(attendance?.lunchMinutes || 0) + Number(attendance?.pausedMinutes || 0),
      requiredProductiveMinutes: adjustedRequiredProductiveMinutes,
      scheduledProductiveMinutes: requiredProductiveMinutes,
      approvedPermissionMinutes,
      shortfallMinutes,
      hoursShortfallDeduction,
      shortHoursPolicyName: shortHoursPolicy?.name || null,
      shortHoursPayPercent,
      breakMinutes: Number(attendance?.breakMinutes || 0),
      lunchMinutes: Number(attendance?.lunchMinutes || 0),
      pausedMinutes: Number(attendance?.pausedMinutes || 0),
      allowedBreakMinutes: Number(allowedBreakMinutes || 0),
      allowedLunchMinutes: Number(allowedLunchMinutes || 0),
      extraBreakMinutes: breakPause.extraMinutes,
      extraLunchMinutes: lunchPause.extraMinutes,
      breakDeduction: pauseDeduction.breakDeduction,
      lunchDeduction: pauseDeduction.lunchDeduction,
      pauseDeduction: pauseDeduction.pauseDeduction,
      breakDeductionMethod: pausePolicy.breakDeductionMethod || "HOURLY_RATE",
      lunchDeductionMethod: pausePolicy.lunchDeductionMethod || "HOURLY_RATE",
      breakDeductionEnabled: Boolean(breakDeductionEnabledForDay),
      lunchDeductionEnabled: Boolean(lunchDeductionEnabledForDay),
      overtimeMinutes,
      overtimePay,
      weeklyOffWorkMinutes,
      weeklyOffWorkMultiplier: weekOff ? Number(weeklyOffWorkMultiplier || 1) : null,
      weeklyOffWorkPay,
      lateMinutes: Number(attendance?.lateMinutes || 0),
      perDaySalary: round2(dailyRate),
      lopDays,
      lopDeduction: round2(lopDeduction),
      halfDayDeduction,
      halfDaySalaryMode: category === "HALF_DAY" ? halfDaySalaryMode : null,
      lateDeductionDays,
      lateDeduction: round2(lateDeduction),
      // Pay not yet punched for is not shown as earned, but is not deducted either.
      earnedSalary: round2(Math.max(0, dailyRate - lopDeduction - unpunchedPay - lateDeduction - hoursShortfallDeduction - pauseDeduction.pauseDeduction + overtimePay + weeklyOffWorkPay)),
    });
  }
  return rows;
};

class PayrollService {
  /**
   * Returns the set of YYYY-MM-DD dates in the range that are covered by an
   * APPROVED leave request whose leave type is unpaid (loss of pay).
   */
  async _getUnpaidLeaveDates(organizationId, employeeId, startDate, endDate) {
    const unpaidRequests = await prisma.leaveRequest.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        leaveType: { isPaid: false },
        startDate: { lte: endDate },
        endDate: { gte: startDate },
      },
      select: { startDate: true, endDate: true, halfDayPeriod: true },
    });

    const dates = new Set();
    for (const req of unpaidRequests) {
      const cursor = new Date(
        Math.max(new Date(req.startDate).getTime(), startDate.getTime())
      );
      const last = new Date(Math.min(new Date(req.endDate).getTime(), endDate.getTime()));
      while (cursor <= last) {
        if (!req.halfDayPeriod) dates.add(toDateKey(cursor));
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }
    return dates;
  }

  async _getHalfDayLeaveDays(organizationId, employeeId, startDate, endDate) {
    const requests = await prisma.leaveRequest.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        totalDays: 0.5,
        startDate: { lte: endDate },
        endDate: { gte: startDate },
      },
      select: { startDate: true, halfDayPeriod: true, leaveType: { select: { isPaid: true } } },
    });
    const days = new Map();
    for (const request of requests) {
      if (request.halfDayPeriod) days.set(toDateKey(request.startDate), Boolean(request.leaveType?.isPaid));
    }
    return days;
  }

  /**
   * 1. Set or update employee salary structure
   */
  async upsertSalaryStructure(organizationId, data) {
    const {
      employeeId,
      annualCtc,
      monthlyCtc,
      baseSalary,
      hra = 0,
      transport = 0,
      transportAllowance,
      special,
      specialAllowance,
      otherAllowance = 0,
      pf = 0,
      esi = 0,
      professionalTax = 0,
      overtimeRate = 1.5,
    } = data;

    if (!employeeId || baseSalary === undefined) {
      const error = new Error("employeeId and baseSalary are required");
      error.statusCode = 400;
      throw error;
    }

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
    });

    if (!employee) {
      const error = new Error("Employee not found in this organization");
      error.statusCode = 404;
      throw error;
    }

    const finalTransport = transport !== undefined ? transport : (transportAllowance || 0);
    // `specialAllowance` is the legacy/API alias. Do not default `special` in
    // destructuring, otherwise the alias is always ignored and saved as 0.
    const finalSpecial = special !== undefined && special !== null && special !== ""
      ? special
      : (specialAllowance ?? 0);
    const finalAnnualCtc = annualCtc !== undefined && annualCtc !== null ? Number(annualCtc) : (monthlyCtc ? Number(monthlyCtc) * 12 : null);
    const finalMonthlyCtc = monthlyCtc !== undefined && monthlyCtc !== null ? Number(monthlyCtc) : (annualCtc ? Number(annualCtc) / 12 : null);

    const updatePayload = {
      annualCtc: finalAnnualCtc,
      monthlyCtc: finalMonthlyCtc,
      baseSalary: Number(baseSalary),
      hra: Number(hra),
      transport: Number(finalTransport),
      special: Number(finalSpecial),
      otherAllowance: Number(otherAllowance),
      pf: Number(pf),
      esi: Number(esi),
      professionalTax: Number(professionalTax),
      overtimeRate: Number(overtimeRate),
    };

    return await prisma.salaryStructure.upsert({
      where: { employeeId },
      update: updatePayload,
      create: {
        organizationId,
        employeeId,
        ...updatePayload,
      },
    });
  }

  /**
   * Set or customise salary for many employees in one request. Each row keeps its own
   * annual CTC; the percentage split is shared. Failures are reported per employee and
   * do not stop the rest. Optionally sends each changed employee an in-app notification.
   */
  async bulkUpsertSalaryStructures(organizationId, data = {}) {
    const entries = Array.isArray(data.entries) ? data.entries : [];
    if (entries.length === 0) {
      const error = new Error("Provide at least one employee salary entry");
      error.statusCode = 400;
      throw error;
    }
    if (entries.length > 1000) {
      const error = new Error("Bulk salary update is limited to 1000 employees per request");
      error.statusCode = 400;
      throw error;
    }

    const split = normalizeSplit(data.split);
    const ids = [...new Set(entries.map((entry) => String(entry?.employeeId || "")).filter(Boolean))];
    const employees = await prisma.employee.findMany({
      where: { organizationId, deletedAt: null, id: { in: ids } },
      select: { id: true, userId: true },
    });
    const employeeById = new Map(employees.map((employee) => [employee.id, employee]));

    const failed = [];
    const planned = [];
    for (const entry of entries) {
      const employeeId = String(entry?.employeeId || "");
      const employee = employeeById.get(employeeId);
      if (!employee) {
        failed.push({ employeeId, message: "Employee not found in this organization" });
        continue;
      }
      try {
        planned.push({ employee, breakdown: buildSalaryBreakdown(entry.annualCtc, split) });
      } catch (err) {
        failed.push({ employeeId, message: err.message });
      }
    }

    // Save in small parallel batches so a large run does not exhaust the connection pool.
    const saved = [];
    for (let i = 0; i < planned.length; i += 10) {
      const batch = planned.slice(i, i + 10);
      const results = await Promise.allSettled(
        batch.map(({ employee, breakdown }) =>
          this.upsertSalaryStructure(organizationId, { employeeId: employee.id, ...breakdown }),
        ),
      );
      results.forEach((result, index) => {
        const { employee, breakdown } = batch[index];
        if (result.status === "fulfilled") saved.push({ employee, breakdown });
        else failed.push({ employeeId: employee.id, message: result.reason?.message || "Save failed" });
      });
    }

    let notified = 0;
    if (data.notify === true) {
      const rows = saved
        .filter(({ employee }) => employee.userId)
        .map(({ employee, breakdown }) => ({
          organizationId,
          userId: employee.userId,
          type: "PAYROLL",
          title: "Salary structure updated",
          message: `Your annual CTC is now ₹${Math.round(breakdown.annualCtc).toLocaleString("en-IN")}.`,
        }));
      if (rows.length) {
        const result = await notificationDelivery.createMany({ data: rows });
        notified = result.count;
      }
    }

    return { updated: saved.length, failed, notified };
  }

  /**
   * 2. Get salary structure for employee
   */
  async getSalaryStructure(organizationId, employeeId) {
    return await prisma.salaryStructure.findFirst({
      where: { organizationId, employeeId },
    });
  }

  /**
   * Payroll for one employee over the organization's payroll cycle (for example 5th to 4th,
   * or the calendar month). Loss-of-pay days, late marks, and permission hours beyond the
   * allowance are deducted at the org's day basis (actual days, fixed 30, or working days).
   */
  async _getCalculationContext(organizationId) {
    const [policy, lateComingRules, shortHoursPolicies, todayDate] = await Promise.all([
      policyService.getPolicy(organizationId),
      policyService.listLateComingRules(organizationId),
      policyService.listShortHoursPolicies(organizationId),
      getOrgDateOnly(organizationId),
    ]);
    return { policy, lateComingRules, shortHoursPolicies, todayDate };
  }

  async calculateEmployeePayroll(organizationId, employeeId, month, year, context = null) {
    const m = parseInt(month);
    const y = parseInt(year);

    const calculationContext = context || await this._getCalculationContext(organizationId);
    const { policy, lateComingRules, shortHoursPolicies = [], todayDate } = calculationContext;
    const period = getPayrollPeriod(m, y, policy.payrollCycleStartDay, policy.payrollCycleEndDay);
    const maxLatesBeforeDeduction = policy.maxLatesBeforeDeduction;
    const lateDeductionPercent = policy.lateDeductionPercent;

    // Fetch employee and salary structure
    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
      include: {
        salaryStructure: true,
        shift: { select: { workingDays: true, startTime: true, endTime: true, flexiblePunching: true, breakMinutes: true, lunchMinutes: true, breakIncluded: true, lunchIncluded: true, totalWorkingMinutes: true } },
        user: { select: { email: true } },
      },
    });

    if (!employee) {
      const error = new Error("Employee not found");
      error.statusCode = 404;
      throw error;
    }

    if (!employee.salaryStructure) {
      const error = new Error(
        `No salary structure configured for ${employee.firstName} (${employee.employeeCode}). Set CTC before generating payroll.`
      );
      error.statusCode = 422;
      throw error;
    }

    const payrollPeriod = periodFromJoiningDate(period, employee.dateOfJoining);
    if (!payrollPeriod) {
      const error = new Error(
        `${employee.firstName} (${employee.employeeCode}) joined after the selected payroll period and is not eligible for ${m}/${y}.`,
      );
      error.statusCode = 422;
      throw error;
    }

    const effectiveBasisDays = resolveDayBasis(policy.payrollDayBasis, period, policy.workingDaysPerMonth);

    const salary = employee.salaryStructure;

    const annualCtc = salary.annualCtc ? Number(salary.annualCtc) : null;
    const monthlyCtc = salary.monthlyCtc ? Number(salary.monthlyCtc) : null;
    const joiningProration = payrollPeriod.start.getTime() > period.start.getTime()
      ? payrollPeriod.days / period.days
      : 1;
    const prorate = (value) => money.multiply(Number(value || 0), joiningProration);
    const baseSalary = prorate(salary.baseSalary);
    const hra = prorate(salary.hra);
    const transport = prorate(salary.transport);
    const special = prorate(salary.special);
    const otherAllowance = prorate(salary.otherAllowance);
    const allowancesTotal = money.sum(hra, transport, special, otherAllowance);
    const pauseSalaryBasisAmount = policy.pauseDeductionSalaryBasis === "MONTHLY_CTC"
      ? (monthlyCtc || (annualCtc ? annualCtc / 12 : salary.baseSalary))
      : policy.pauseDeductionSalaryBasis === "GROSS_SALARY"
        ? money.sum(salary.baseSalary, salary.hra, salary.transport, salary.special, salary.otherAllowance)
        : salary.baseSalary;
    const pf = Number(salary.pf || 0);
    const esi = Number(salary.esi || 0);
    const professionalTax = Number(salary.professionalTax || 0);
    const overtimeMultiplier = Number(salary.overtimeRate) || 1.5;

    const dailyRate = money.divide(salary.baseSalary, effectiveBasisDays);
    const hourlyRate = money.divide(dailyRate, 8);
    const pauseHourlyRate = money.divide(money.divide(pauseSalaryBasisAmount, effectiveBasisDays), 8);

    const todayKey = toIsoKey(todayDate);

    // Attendance rows for the cycle, and the per-day status they record
    const storedAttendances = await prisma.attendance.findMany({
      where: {
        employeeId,
        organizationId,
        date: { gte: payrollPeriod.start, lte: payrollPeriod.end },
      },
    });
    // A past day with a punch-in but no punch-out is not a worked day: no hours
    // were recorded, so it is an absence (not "late" plus a full-day short-hours
    // charge on top). The nightly marker converts these rows, but a day it missed
    // would otherwise stay LATE/PRESENT here. Flexible and overnight shifts can
    // legitimately span midnight, so they are left alone, as is today's open session.
    const shiftForOpenSessions = employee.shift;
    const overnightShift = Boolean(shiftForOpenSessions?.startTime && shiftForOpenSessions?.endTime && shiftForOpenSessions.endTime <= shiftForOpenSessions.startTime);
    const openSessionIsAbsence = !shiftForOpenSessions?.flexiblePunching && !overnightShift;
    const attendances = storedAttendances.map((att) => (
      openSessionIsAbsence
        && att.checkIn && !att.checkOut
        && toIsoKey(att.date) < todayKey
        && ["PRESENT", "LATE", "SHORT_HOURS"].includes(att.status)
        && !att.wfhNote?.startsWith("SHOOT:")
        ? { ...att, status: "ABSENT", workingMinutes: 0, overtimeMinutes: 0, lateMinutes: 0, missingPunchOut: true }
        : att
    ));
    const attendanceStatusByKey = new Map(attendances.map((att) => [toIsoKey(att.date), att.status]));
    const attendanceByKey = new Map(attendances.map((att) => [toIsoKey(att.date), att]));
    // Overtime session timestamps are additive columns. During a rolling
    // deployment the API can briefly run against a database that has not
    // applied their migration yet; payroll must still recalculate from
    // attendance instead of turning the whole request into HTTP 500.
    const approvedOtSessions = await safeOptionalFindMany(prisma.overtimeRequest, {
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        AND: [
          {
            OR: [
              { attendance: { date: { gte: payrollPeriod.start, lte: payrollPeriod.end } } },
              { attendanceId: null, plannedDate: { gte: payrollPeriod.start, lte: payrollPeriod.end } },
            ],
          },
          {
            OR: [
              { plannedStartTime: null },
              { otCheckIn: { not: null }, otCheckOut: { not: null } },
              { plannedDate: { lt: todayDate }, plannedStartTime: { not: null } },
            ],
          },
        ],
      },
      select: { approvedMinutes: true, requestedMinutes: true, plannedDate: true, plannedStartTime: true, createdAt: true, otCheckIn: true, otCheckOut: true, attendance: { select: { date: true } } },
    });
    const approvedOvertimeByKey = new Map();
    const approvedSessionsWithRetroFlag = await Promise.all(approvedOtSessions.map(async (session) => ({
      ...session,
      pastPunchBasedRequest: Boolean(
        session.plannedStartTime
        && session.plannedDate
        && toIsoKey(await getOrgDateOnly(organizationId, new Date(session.createdAt))) > toIsoKey(session.plannedDate)
      ),
    })));
    for (const session of approvedSessionsWithRetroFlag) {
      const { pastPunchBasedRequest } = session;
      if (session.plannedStartTime && !(session.otCheckIn && session.otCheckOut) && !pastPunchBasedRequest) continue;
      // Approved past-day OT is stored on attendance too. With approval not
      // required, count that attendance value once instead of adding it again.
      if ((pastPunchBasedRequest || !session.plannedStartTime) && !policy.requireOtApproval && !session.otCheckIn) continue;
      const sessionDate = session.attendance?.date || session.plannedDate;
      if (!sessionDate) continue;
      const key = toIsoKey(sessionDate);
      approvedOvertimeByKey.set(key, Number(approvedOvertimeByKey.get(key) || 0) + Number(session.approvedMinutes ?? session.requestedMinutes ?? 0));
    }
    const approvedDayOffWork = await safeOptionalFindMany(prisma.dayOffWorkRequest, {
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        date: { gte: payrollPeriod.start, lte: payrollPeriod.end },
      },
      select: { date: true },
    });
    const approvedDayOffWorkKeys = new Set(approvedDayOffWork.map((row) => toIsoKey(row.date)));

    // An ON_LEAVE attendance row does not say whether the leave was paid — that
    // lives on LeaveType.isPaid. Without this lookup, loss-of-pay leave would be
    // counted as paid leave and the employee would be paid in full.
    const unpaidLeaveKeys = await this._getUnpaidLeaveDates(organizationId, employeeId, payrollPeriod.start, payrollPeriod.end);
    const halfDayLeaveByKey = await this._getHalfDayLeaveDays(organizationId, employeeId, payrollPeriod.start, payrollPeriod.end);

    // Company-wide holidays plus holidays for this employee's branch
    const holidays = await prisma.holiday.findMany({
      where: {
        organizationId,
        date: { gte: payrollPeriod.start, lte: payrollPeriod.end },
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
      select: { date: true, name: true, type: true },
    });
    const holidayKeys = new Set(holidays.map((holiday) => toIsoKey(holiday.date)));
    const holidayByKey = new Map(holidays.map((holiday) => [toIsoKey(holiday.date), holiday]));

    // Company-wide leave that covers this cycle: all employees, or only this branch
    const companyLeaves = await prisma.companyLeave.findMany({
      where: {
        organizationId,
        startDate: { lte: payrollPeriod.end },
        endDate: { gte: payrollPeriod.start },
        OR: [{ branchId: null }, ...(employee.branchId ? [{ branchId: employee.branchId }] : [])],
      },
      select: { startDate: true, endDate: true, title: true, reason: true, isPaid: true },
    });
    const companyLeaveByKey = buildCompanyLeaveMap(companyLeaves, payrollPeriod);

    // Keep the approved permission minutes per day so authorised time away is
    // removed from that day's productive-hours target.
    const approvedPermissions = await safeOptionalFindMany(prisma.permissionRequest, {
        where: { organizationId, employeeId, status: "APPROVED", date: { gte: payrollPeriod.start, lte: payrollPeriod.end } },
        select: { date: true, hours: true, startTime: true, endTime: true, startedAt: true, endedAt: true },
      }, {
        where: { organizationId, employeeId, status: "APPROVED", date: { gte: payrollPeriod.start, lte: payrollPeriod.end } },
        select: { date: true, hours: true, startTime: true, endTime: true },
      });
    const permissionMinutesByKey = new Map();
    approvedPermissions.forEach((row) => {
      const minutes = row.startedAt && row.endedAt
        ? Math.max(0, Math.round((new Date(row.endedAt).getTime() - new Date(row.startedAt).getTime()) / 60000))
        : row.startTime && row.endTime
          ? Math.max(0, (Number(row.endTime.split(":")[0]) * 60 + Number(row.endTime.split(":")[1])) - (Number(row.startTime.split(":")[0]) * 60 + Number(row.startTime.split(":")[1])))
          : Math.round(Number(row.hours || 0) * 60);
      const key = toIsoKey(row.date);
      permissionMinutesByKey.set(key, Number(permissionMinutesByKey.get(key) || 0) + minutes);
    });

    // A manager-approved permission is paid attendance for the whole date,
    // even when the employee has no punch record for that day. Preserve any
    // existing attendance status so half-day leave and other classifications
    // keep their established behavior.
    for (const row of approvedPermissions) {
      const key = toIsoKey(row.date);
      if (!attendanceByKey.has(key)) {
        const permissionMinutes = Math.min(
          productiveMinutesForShift(employee.shift),
          Number(permissionMinutesByKey.get(key) || 0),
        );
        const attendance = {
          status: "PRESENT",
          workingMinutes: Math.max(0, productiveMinutesForShift(employee.shift) - permissionMinutes),
          overtimeMinutes: 0,
          lateMinutes: 0,
          virtualApprovedPermission: true,
        };
        attendanceByKey.set(key, attendance);
        attendanceStatusByKey.set(key, attendance.status);
      }
    }

    const dayCounts = classifyPayrollDays({
      period: payrollPeriod,
      asOf: todayDate,
      workingDays: parseWorkingDays(employee.shift?.workingDays),
      holidayKeys,
      attendanceStatusByKey,
      unpaidLeaveKeys,
      halfDayLeaveByKey,
      companyLeaveByKey,
      todayKey,
    });

    const dailyPayroll = buildDailyPayrollLedger({
      period: payrollPeriod,
      asOf: todayDate,
      workingDays: parseWorkingDays(employee.shift?.workingDays),
      holidayKeys,
      holidayByKey,
      attendanceByKey,
      approvedOvertimeByKey,
      approvedDayOffWorkKeys,
      attendanceOvertimeAllowed: !policy.requireOtApproval,
      permissionMinutesByKey,
      unpaidLeaveKeys,
      halfDayLeaveByKey,
      companyLeaveByKey,
      todayKey,
      dailyRate,
      hourlyRate,
      requiredProductiveMinutes: productiveMinutesForShift(employee.shift),
      overtimeMultiplier,
      weeklyOffWorkMultiplier: Number(policy.weeklyOffWorkMultiplier || 1),
      weeklyOffWorkCountsAsOvertime: Boolean(policy.weeklyOffWorkCountsAsOvertime),
      lateComingRules,
      shortHoursPolicies,
      maxLatesBeforeDeduction,
      lateDeductionPercent,
      pausePolicy: policy,
      halfDaySalaryMode: policy.halfDaySalaryMode,
      halfDayThresholdMinutes: policy.halfDayThresholdMinutes ?? 240,
      allowedBreakMinutes: employee.shift?.breakIncluded === false ? 0 : Number(employee.shift?.breakMinutes || 0),
      allowedLunchMinutes: employee.shift?.lunchIncluded === false ? 0 : Number(employee.shift?.lunchMinutes || 0),
      pauseHourlyRate,
    });

    const holidayList = dailyPayroll
      .filter((row) => row.status === "HOLIDAY" || row.status === "WEEK_OFF")
      .map((row) => ({ date: row.date, name: row.holidayName || row.note }));
    const companyLeaveList = dailyPayroll
      .filter((row) => row.status === "COMPANY_LEAVE_PAID" || row.status === "COMPANY_LEAVE_UNPAID")
      .map((row) => ({
        date: row.date,
        title: (row.companyLeaveTitles || []).join(", ") || row.note,
        isPaid: row.status === "COMPANY_LEAVE_PAID",
      }));

    let totalOvertimeMinutes = 0;
    const weeklyOffDateKeys = new Set(dailyPayroll.filter((row) => row.status === "WEEK_OFF").map((row) => row.date));
    if (!policy.requireOtApproval) {
      attendances.forEach((att) => {
        // Shoot OT is paid only through its approved settlement below.
        if (!att.wfhNote?.startsWith("SHOOT:") && !weeklyOffDateKeys.has(toIsoKey(att.date))) totalOvertimeMinutes += att.overtimeMinutes || 0;
      });
      totalOvertimeMinutes += [...approvedOvertimeByKey.values()].reduce((sum, minutes) => sum + Number(minutes || 0), 0);
    } else {
      const approvedOt = await safeOptionalFindMany(prisma.overtimeRequest, {
        where: {
          organizationId,
          employeeId,
          status: "APPROVED",
          // A plan for today/future is payable only after a completed OT
          // session. A past-day claim is different: HR approves it against the
          // completed attendance punches already on file.
          AND: [
            {
              OR: [
                { attendance: { date: { gte: payrollPeriod.start, lte: payrollPeriod.end } } },
                { attendanceId: null, plannedDate: { gte: payrollPeriod.start, lte: payrollPeriod.end } },
              ],
            },
            {
              OR: [
                { plannedStartTime: null },
                { otCheckIn: { not: null }, otCheckOut: { not: null } },
                { plannedDate: { lt: todayDate }, plannedStartTime: { not: null } },
              ],
            },
          ],
        },
        select: { approvedMinutes: true, requestedMinutes: true, plannedDate: true, plannedStartTime: true, createdAt: true, otCheckIn: true, otCheckOut: true, attendance: { select: { wfhNote: true } } },
      });
      const approvedRowsWithRetroFlag = await Promise.all(approvedOt.map(async (row) => ({
        ...row,
        pastPunchBasedRequest: Boolean(
          row.plannedStartTime
          && row.plannedDate
          && toIsoKey(await getOrgDateOnly(organizationId, new Date(row.createdAt))) > toIsoKey(row.plannedDate)
        ),
      })));
      totalOvertimeMinutes = approvedRowsWithRetroFlag.reduce(
        (sum, row) => {
          const { pastPunchBasedRequest } = row;
          if (row.plannedStartTime && !(row.otCheckIn && row.otCheckOut) && !pastPunchBasedRequest) return sum;
          return row.attendance?.wfhNote?.startsWith("SHOOT:") ? sum : sum + (row.approvedMinutes ?? row.requestedMinutes ?? 0);
        },
        0
      );
      const weeklyOffKeys = new Set(dailyPayroll.filter((row) => row.status === "WEEK_OFF").map((row) => row.date));
      totalOvertimeMinutes += attendances.reduce((sum, attendance) => {
        const key = toIsoKey(attendance.date);
        if (!approvedDayOffWorkKeys.has(key) || weeklyOffKeys.has(key) || attendance.wfhNote?.startsWith("SHOOT:") || !attendance.checkIn || !attendance.checkOut) return sum;
        return sum + Number(attendance.overtimeMinutes || 0);
      }, 0);
    }

    // Shoot settlements are deliberately separate from attendance overtime. They
    // enter payroll only after HR approves the settlement and marks it READY.
    let approvedShootSettlements = [];
    try {
      approvedShootSettlements = await prisma.shootSettlement.findMany({
        where: { organizationId, employeeId, status: "APPROVED", payrollStatus: "READY", shootDate: { lte: payrollPeriod.end } },
        select: { id: true, approvedShootMinutes: true, approvedShootOtMinutes: true, approvedTravelOtMinutes: true, approvedTravelOtAmount: true, approvedAllowanceAmount: true, approvedExpenseAmount: true, travelMinutes: true, travelAllowanceAmount: true, travelAllowancePayslipId: true, travelLocationName: true, travelHoursSnapshot: true, shootDate: true, shootRequest: { select: { shootName: true, location: true } } },
      });
    } catch (error) {
      // A rollout may deploy the payroll code before the additive settlement table.
      // Keep existing payroll usable until the migration is applied.
      if (error?.code !== "P2021" && error?.code !== "P2022") throw error;
    }
    const approvedShootTravelAllowances = await safeOptionalFindMany(prisma.shootSettlement, {
      where: { organizationId, employeeId, status: "APPROVED", travelAllowancePayslipId: null, travelAllowanceAmount: { gt: 0 }, shootDate: { lte: payrollPeriod.end } },
      select: { id: true, shootDate: true, travelLocationName: true, travelHoursSnapshot: true, travelAllowanceAmount: true, shootRequest: { select: { location: true } } },
      orderBy: { shootDate: "asc" },
    });
    // Travel minutes never contribute to overtime. A configured allowance is
    // added separately as a location-based earning after settlement approval.
    totalOvertimeMinutes += approvedShootSettlements.reduce((sum, row) => sum + Number(row.approvedShootOtMinutes || 0), 0);

    // A reviewed monthly allocation is the source of truth for how approved OT
    // is settled. Permission, leave and comp-off portions are already credited
    // as entitlements; only the chosen cash remainder is payable here.
    const overtimeAllocation = await safeOptionalFindUnique(prisma.overtimeAllocation, {
      where: { employeeId_month_year: { employeeId, month: m, year: y } },
      select: { id: true, status: true, approvedMinutes: true, permissionMinutes: true, leaveMinutes: true, compOffMinutes: true, cashMinutes: true, settledPermissionMinutes: true, settledLeaveMinutes: true, settledCompOffMinutes: true, settledCashMinutes: true },
    });
    if (overtimeAllocation && (overtimeAllocation.status === "APPROVED" || overtimeAllocation.settledCashMinutes != null)) {
      totalOvertimeMinutes = Math.max(0, Number(overtimeAllocation.settledCashMinutes ?? overtimeAllocation.cashMinutes ?? 0));
      // An allocation only covers this cycle's OT, so shoot OT carried over from
      // an earlier cycle is paid on top of it.
      totalOvertimeMinutes += approvedShootSettlements.reduce((sum, row) => new Date(row.shootDate) < payrollPeriod.start ? sum + Number(row.approvedShootOtMinutes || 0) : sum, 0);
    }

    // With cash payout off, regular OT that was not converted to permission,
    // leave or comp-off is not paid; it closes with the month. Shoot OT has its
    // own settlement flow and is still paid.
    if (policy.otCashPayoutEnabled === false) {
      totalOvertimeMinutes = approvedShootSettlements.reduce((sum, row) => sum + Number(row.approvedShootOtMinutes || 0), 0);
    }

    const weeklyOffWorkedMinutes = dailyPayroll.reduce((sum, row) => sum + Number(row.weeklyOffWorkMinutes || 0), 0);
    const { overtimeMinutes, overtimeHours } = buildOvertimeTotals({
      regularOvertimeMinutes: totalOvertimeMinutes,
      weeklyOffWorkMinutes: weeklyOffWorkedMinutes,
      countWeeklyOffAsOvertime: policy.weeklyOffWorkCountsAsOvertime,
    });
    const overtimePay = money.multiply(hourlyRate, overtimeMinutes / 60 * overtimeMultiplier);

    // Permission hours approved in this cycle. The monthly allowance covers the first hours in
    // each cycle; hours beyond it are charged at the hourly rate.
    const approvedPermissionHours = approvedPermissions.reduce((sum, row) => {
      // New permission sessions are charged by the GPS-verified time captured
      // by the employee. Keep the requested hours for older records that do
      // not have a timer session yet.
      if (row.startedAt && row.endedAt) {
        return sum + Math.max(0, (new Date(row.endedAt).getTime() - new Date(row.startedAt).getTime()) / 3_600_000);
      }
      return sum + Number(row.hours || 0);
    }, 0);
    const permission = computePermissionDeduction({
      approvedHours: approvedPermissionHours,
      allowanceHours: Number(policy.monthlyPermissionHours || 0) + (overtimeAllocation && (overtimeAllocation.status === "APPROVED" || overtimeAllocation.settledPermissionMinutes != null) ? Number(overtimeAllocation.settledPermissionMinutes ?? overtimeAllocation.permissionMinutes ?? 0) / 60 : 0),
      dailyRate,
    });

    const unpaidLeaveDays = Math.max(0, dayCounts.unpaidLeaveDays);
    const unpaidLeaveDeduction = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.lopDeduction || 0), 0));
    const lateCount = dayCounts.lateCount;
    const lateDeduction = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.lateDeduction || 0), 0));
    const hoursShortfallDeduction = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.hoursShortfallDeduction || 0), 0));
    const breakDeduction = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.breakDeduction || 0), 0));
    const lunchDeduction = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.lunchDeduction || 0), 0));
    const pauseDeduction = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.pauseDeduction || 0), 0));
    const statutoryDeductions = money.sum(pf, esi, professionalTax);
    const deductionsTotal = money.sum(
      unpaidLeaveDeduction,
      hoursShortfallDeduction,
      lateDeduction,
      pauseDeduction,
      permission.deduction,
      statutoryDeductions
    );

    // Fetch approved unbundled expense claims for this employee
    const approvedExpenses = await prisma.expenseClaim.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        payslipId: null,
      },
    });

    // Approved location-based travel allowance is a separate earning. It is
    // linked to the generated payslip before approval so two payroll runs
    // cannot claim the same request. Travel hours never feed overtime minutes.
    const approvedTravelAllowances = await safeOptionalFindMany(prisma.travelAllowanceRequest, {
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        payslipId: null,
        OR: [
          { travelDate: { gte: payrollPeriod.start, lte: payrollPeriod.end } },
          { travelDate: { lt: payrollPeriod.start }, reviewedAt: { gte: payrollPeriod.start, lte: payrollPeriod.end } },
        ],
      },
      select: { id: true, travelDate: true, locationName: true, travelHours: true, allowanceAmount: true },
      orderBy: { travelDate: "asc" },
    });
    const shootTravelAllowance = money.sum(...approvedShootTravelAllowances.map((row) => row.travelAllowanceAmount || 0));
    const travelAllowance = money.sum(...approvedTravelAllowances.map((row) => row.allowanceAmount), shootTravelAllowance);
    const travelAllowanceBreakdown = [
      ...approvedTravelAllowances.map((row) => ({
      id: row.id,
      date: row.travelDate,
      location: row.locationName,
      hours: Number(row.travelHours),
      amount: Number(row.allowanceAmount),
      source: "LOCATION_REQUEST",
    })),
      ...approvedShootTravelAllowances.map((row) => ({
        id: row.id,
        date: row.shootDate,
        location: row.travelLocationName || row.shootRequest?.location || "Shoot travel",
        hours: Number(row.travelHoursSnapshot || 0),
        amount: Number(row.travelAllowanceAmount),
        source: "SHOOT_SETTLEMENT",
      })),
    ];

    const shootReimbursements = approvedShootSettlements.reduce((sum, row) => sum + Math.max(0, Number(row.approvedAllowanceAmount || 0) - Number(row.travelAllowanceAmount || 0)) + Number(row.approvedExpenseAmount || 0), 0);
    const reimbursements = money.sum(...approvedExpenses.map((exp) => exp.amount), shootReimbursements);

    const loanService = require("./loan.service");
    const loanPreview = await loanService.recoverForPayroll({
      organizationId,
      employeeId,
      month: m,
      year: y,
      commit: false,
    });
    const loanRecovery = money.round(loanPreview.total || 0);

    const weeklyOffWorkPay = money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.weeklyOffWorkPay || 0), 0));
    const grossSalary = money.sum(baseSalary, allowancesTotal, overtimePay, weeklyOffWorkPay, travelAllowance);
    const netSalary = money.atLeastZero(
      money.subtract(
        money.sum(money.subtract(grossSalary, deductionsTotal), reimbursements),
        loanRecovery,
      ),
    );

    return {
      employee: {
        id: employee.id,
        name: `${employee.firstName} ${employee.lastName || ""}`.trim(),
        employeeCode: employee.employeeCode,
        email: employee.user?.email,
      },
      period: {
        month: m,
        year: y,
        start: toIsoKey(payrollPeriod.start),
        end: toIsoKey(payrollPeriod.end),
        days: payrollPeriod.days,
        daysInMonth: payrollPeriod.days,
        workingDays: effectiveBasisDays,
        dayBasis: policy.payrollDayBasis,
        // True while the cycle is still running: the figures are a preview, not a payroll run.
        provisional: todayDate.getTime() <= payrollPeriod.end.getTime(),
      },
      attendanceSummary: {
        presentDays: dayCounts.presentDays,
        // Include half-day attendance and approved half-day leave in the
        // visible calendar count. This is display-only; LOP remains governed
        // by the existing paid/unpaid rules above.
        halfDays: dailyPayroll.filter((row) => ["HALF_DAY", "PAID_HALF_DAY_LEAVE", "UNPAID_HALF_DAY_LEAVE"].includes(row.status)).length,
        halfDaySalaryMode: policy.halfDaySalaryMode,
        halfDayDeduction: money.round(dailyPayroll.reduce((sum, row) => sum + Number(row.halfDayDeduction || 0), 0)),
        paidLeaveDays: dayCounts.paidLeaveDays,
        unpaidLeaveDays,
        lateCount,
        // The Holidays bucket includes explicit holidays and regular weekly-offs.
        // Uploaded company leave remains in its own bucket below.
        holidayDays: dayCounts.holidayDays + dayCounts.weekOffDays,
        holidayList,
        weekOffDays: dayCounts.weekOffDays,
        companyLeaveDays: dayCounts.companyLeaveDays,
        companyLeaveList,
        overtimeMinutes,
        overtimeHours,
        overtimePay,
        weeklyOffWorkPay,
        hourlyRate: money.round(hourlyRate),
        pauseHourlyRate: money.round(pauseHourlyRate),
        breakDeduction: breakDeduction,
        lunchDeduction: lunchDeduction,
        pauseDeduction: pauseDeduction,
        breakDeductionMethod: policy.breakDeductionMethod,
        lunchDeductionMethod: policy.lunchDeductionMethod,
        overtimeMultiplier,
        lateMinutes: dailyPayroll.reduce((sum, row) => sum + Number(row.lateMinutes || 0), 0),
        lopDeduction: unpaidLeaveDeduction,
        permissionHours: round2(approvedPermissionHours),
        permissionMinutes: Math.round(approvedPermissionHours * 60),
        permissionExcessHours: permission.excessHours,
        permissionExcessMinutes: Math.round(permission.excessHours * 60),
        overtimeAllocation: overtimeAllocation ? {
          id: overtimeAllocation.id,
          status: overtimeAllocation.status,
          approvedMinutes: Number(overtimeAllocation.approvedMinutes || 0),
          permissionMinutes: Number(overtimeAllocation.settledPermissionMinutes ?? overtimeAllocation.permissionMinutes ?? 0),
          leaveMinutes: Number(overtimeAllocation.settledLeaveMinutes ?? overtimeAllocation.leaveMinutes ?? 0),
          compOffMinutes: Number(overtimeAllocation.settledCompOffMinutes ?? overtimeAllocation.compOffMinutes ?? 0),
          cashMinutes: Number(overtimeAllocation.settledCashMinutes ?? overtimeAllocation.cashMinutes ?? 0),
        } : null,
      },
      dailyPayroll,
      salaryBreakdown: {
        annualCtc,
        monthlyCtc,
        configuredBaseSalary: Number(salary.baseSalary || 0),
        baseSalary,
        hra,
        transport,
        special,
        otherAllowance,
        allowancesTotal,
        hourlyRate: money.round(hourlyRate),
        dailyRate: money.round(dailyRate),
        overtimePay,
        weeklyOffWorkPay,
        travelAllowance,
        grossSalary,
      },
      deductions: {
        unpaidLeaveDeduction,
        hoursShortfallDeduction,
        lateDeduction,
        breakDeduction,
        lunchDeduction,
        pauseDeduction,
        permissionDeduction: permission.deduction,
        pfDeduction: pf,
        esiDeduction: esi,
        ptDeduction: professionalTax,
        statutoryDeductions,
        loanRecovery,
        deductionsTotal: money.sum(deductionsTotal, loanRecovery),
      },
      loanRecoveryDetails: loanPreview.recoveries || [],
      reimbursements,
      approvedExpenses: approvedExpenses.map((e) => ({
        id: e.id,
        title: e.title,
        amount: Number(e.amount),
        category: e.category,
        date: e.date,
      })),
      approvedShootSettlements: approvedShootSettlements.map((settlement) => ({
        id: settlement.id,
        shootDate: settlement.shootDate,
        shootName: settlement.shootRequest?.shootName || "Shoot",
        location: settlement.shootRequest?.location || null,
        travelMinutes: Number(settlement.travelMinutes || 0),
        approvedShootMinutes: Number(settlement.approvedShootMinutes || 0),
        approvedShootOtMinutes: Number(settlement.approvedShootOtMinutes || 0),
        approvedTravelOtMinutes: Number(settlement.approvedTravelOtMinutes || 0),
        approvedTravelOtAmount: Number(settlement.approvedTravelOtAmount || 0),
        approvedAllowanceAmount: Number(settlement.approvedAllowanceAmount || 0),
        approvedExpenseAmount: Number(settlement.approvedExpenseAmount || 0),
        travelLocationName: settlement.travelLocationName || null,
        travelHoursSnapshot: Number(settlement.travelHoursSnapshot || 0),
        travelAllowanceAmount: settlement.travelAllowancePayslipId ? 0 : Number(settlement.travelAllowanceAmount || 0),
      })),
      approvedTravelAllowances: travelAllowanceBreakdown,
      netSalary,
    };
  }

  /**
   * Payroll cycle for a month: the period, the day basis, and whether the run can be generated yet.
   */
  async getPayrollCycle(organizationId, month, year) {
    const policy = await policyService.getPolicy(organizationId);
    const period = getPayrollPeriod(month, year, policy.payrollCycleStartDay, policy.payrollCycleEndDay);
    const today = await getOrgDateOnly(organizationId);
    return {
      month: parseInt(month),
      year: parseInt(year),
      start: toIsoKey(period.start),
      end: toIsoKey(period.end),
      days: period.days,
      dayBasis: policy.payrollDayBasis,
      basisDays: resolveDayBasis(policy.payrollDayBasis, period, policy.workingDaysPerMonth),
      today: toIsoKey(today),
      canGenerate: today.getTime() > period.end.getTime(),
      generateAfter: toIsoKey(period.end),
    };
  }

  /**
   * Preview every active employee who has a salary structure.
   */
  async calculateOrganizationPayroll(organizationId, month, year) {
    const calculationContext = await this._getCalculationContext(organizationId);
    const { policy } = calculationContext;
    const period = getPayrollPeriod(month, year, policy.payrollCycleStartDay, policy.payrollCycleEndDay);
    const employees = await prisma.employee.findMany({
      where: payrollEmployeeWhere(organizationId, period),
      select: {
        id: true,
        employeeCode: true,
        firstName: true,
        salaryStructure: { select: { id: true } },
      },
    });

    const previews = [];
    const skipped = [];

    // Do not spend a full payroll calculation on employees who cannot produce a
    // result. This is especially important for seeded/imported workforces where
    // many active profiles have not had CTC configured yet.
    const configured = employees.filter((employee) => employee.salaryStructure);
    skipped.push(...employees
      .filter((employee) => !employee.salaryStructure)
      .map((employee) => ({
        employeeId: employee.id,
        employeeCode: employee.employeeCode,
        reason: `No salary structure configured for ${employee.firstName} (${employee.employeeCode}). Set CTC before generating payroll.`,
      })));

    // Each employee calculation reads attendance, leave, permissions, expenses,
    // loans, and policy data. Keep concurrency bounded so a large organization
    // does not exhaust the Prisma/Postgres connection pool or hit a request
    // timeout while still avoiding the old serial N+1 wait.
    const batchSize = 6;
    for (let index = 0; index < configured.length; index += batchSize) {
      const batch = configured.slice(index, index + batchSize);
      const results = await Promise.allSettled(
        batch.map((employee) => this.calculateEmployeePayroll(organizationId, employee.id, month, year, calculationContext)),
      );
      results.forEach((result, resultIndex) => {
        const employee = batch[resultIndex];
        if (result.status === "fulfilled") {
          previews.push(result.value);
        } else {
          skipped.push({
            employeeId: employee.id,
            employeeCode: employee.employeeCode,
            reason: result.reason?.message || "Payroll calculation failed",
          });
        }
      });
    }

    return { month: parseInt(month, 10), year: parseInt(year, 10), previews, skipped };
  }

  /**
   * 4. Generate payslips for the entire organization for a month/year
   */
  async generateOrganizationPayslips(organizationId, month, year, onProgress = null) {
    const m = parseInt(month);
    const y = parseInt(year);

    // Regenerating a run that has already been approved or paid out would rewrite
    // settled amounts and silently reset the run to pending. Refuse instead.
    const lockedCount = await prisma.payslip.count({
      where: {
        organizationId,
        month: m,
        year: y,
        status: { in: LOCKED_PAYSLIP_STATUSES },
      },
    });

    if (lockedCount > 0) {
      const err = new Error(
        `Payroll for ${m}/${y} is locked: ${lockedCount} payslip(s) are already approved or disbursed. Reject them first if you need to regenerate.`
      );
      err.statusCode = 409;
      throw err;
    }

    // A cycle is generated only after its last day has ended, so the figures are final.
    // Reuse the calculation context below instead of querying policy and the
    // organization date once for the guard and again for every employee.
    const calculationContext = await this._getCalculationContext(organizationId);
    const { policy, todayDate } = calculationContext;
    const period = getPayrollPeriod(m, y, policy.payrollCycleStartDay, policy.payrollCycleEndDay);
    if (todayDate.getTime() <= period.end.getTime()) {
      const err = new Error(
        `Payroll for ${m}/${y} covers ${toIsoKey(period.start)} to ${toIsoKey(period.end)}. Generate it after ${toIsoKey(period.end)} ends; the preview is available now.`
      );
      err.statusCode = 422;
      throw err;
    }

    const employees = await prisma.employee.findMany({
      where: payrollEmployeeWhere(organizationId, period),
    });

    const generated = [];
    const skipped = [];

    // Re-generation used to look up and detach the previous payslip inside the
    // employee loop. That added up to three extra round trips per employee.
    // Load the run once and clear all recyclable links in bulk before calculating.
    const existingPayslips = await prisma.payslip.findMany({
      where: { organizationId, month: m, year: y },
      select: { id: true, employeeId: true, status: true, shootSettlementBreakdown: true, travelAllowanceBreakdown: true },
    });
    const recyclablePayslips = existingPayslips.filter((payslip) => !LOCKED_PAYSLIP_STATUSES.includes(payslip.status));
    if (recyclablePayslips.length) {
      const recyclableIds = recyclablePayslips.map((payslip) => payslip.id);
      // Release exactly what these payslips paid. A settlement can be paid in a
      // later cycle than its shoot date, so the date cannot identify it.
      const paidSettlementIds = recyclablePayslips.flatMap((payslip) => (Array.isArray(payslip.shootSettlementBreakdown) ? payslip.shootSettlementBreakdown : []).map((item) => item.id).filter(Boolean));
      const paidTravelAllowanceIds = recyclablePayslips.flatMap((payslip) => (Array.isArray(payslip.travelAllowanceBreakdown) ? payslip.travelAllowanceBreakdown : []).map((item) => item.id).filter(Boolean));
      const shootTravelAllowanceIds = recyclablePayslips.flatMap((payslip) => (Array.isArray(payslip.travelAllowanceBreakdown) ? payslip.travelAllowanceBreakdown : []).filter((item) => item.source === "SHOOT_SETTLEMENT").map((item) => item.id).filter(Boolean));
      await Promise.all([
        prisma.expenseClaim.updateMany({
          where: { organizationId, payslipId: { in: recyclableIds } },
          data: { payslipId: null, status: "APPROVED" },
        }),
        prisma.shootSettlement.updateMany({
          where: { organizationId, id: { in: paidSettlementIds }, payrollStatus: "PROCESSED" },
          data: { payrollStatus: "READY" },
        }),
        prisma.travelAllowanceRequest?.updateMany ? prisma.travelAllowanceRequest.updateMany({
          where: { organizationId, id: { in: paidTravelAllowanceIds }, payslipId: { in: recyclableIds }, status: "APPROVED" },
          data: { payslipId: null },
        }) : Promise.resolve({ count: 0 }),
        prisma.shootSettlement?.updateMany ? prisma.shootSettlement.updateMany({
          where: { organizationId, id: { in: shootTravelAllowanceIds }, travelAllowancePayslipId: { in: recyclableIds }, status: "APPROVED" },
          data: { travelAllowancePayslipId: null },
        }) : Promise.resolve({ count: 0 }),
      ]);
    }
    // A payslip on Hold stays on Hold when recalculated; otherwise the next
    // "Approve all" would release and pay it.
    const heldEmployeeIds = new Set(existingPayslips.filter((payslip) => payslip.status === "ON_HOLD").map((payslip) => payslip.employeeId));

    // Calculation is read-heavy and independent per employee. Calculate in
    // bounded batches, then persist payslips sequentially so expense, OT,
    // settlement and loan ledger updates remain ordered and safe.
    const calculatedPayrolls = new Map();
    const calculationBatchSize = 6;
    for (let index = 0; index < employees.length; index += calculationBatchSize) {
      const batch = employees.slice(index, index + calculationBatchSize);
      const results = await Promise.allSettled(
        batch.map((employee) => this.calculateEmployeePayroll(organizationId, employee.id, m, y, calculationContext)),
      );
      results.forEach((result, resultIndex) => {
        const employee = batch[resultIndex];
        if (result.status === "fulfilled") {
          calculatedPayrolls.set(employee.id, result.value);
        } else {
          skipped.push({
            employeeId: employee.id,
            employeeCode: employee.employeeCode,
            reason: result.reason?.message || "Payroll calculation failed",
          });
        }
      });
      if (onProgress && employees.length > 0) {
        await onProgress(Math.min(70, Math.round(((index + batch.length) / employees.length) * 70)));
      }
    }

    for (let index = 0; index < employees.length; index += 1) {
      const emp = employees[index];
      const payroll = calculatedPayrolls.get(emp.id);
      if (!payroll) {
        if (onProgress && employees.length > 0) {
          await onProgress(70 + Math.round(((index + 1) / employees.length) * 30));
        }
        continue;
      }

      const tdsDeduction = await statutoryService.monthlyTdsForEmployee(organizationId, emp.id);
      const deductionsWithTds = money.sum(payroll.deductions.deductionsTotal, tdsDeduction);
      const netAfterTds = money.atLeastZero(money.subtract(payroll.netSalary, tdsDeduction));

      const payslipPayload = {
        workingDays: payroll.period.workingDays,
        periodStart: new Date(payroll.period.start),
        periodEnd: new Date(payroll.period.end),
        permissionDeduction: payroll.deductions.permissionDeduction || 0,
        presentDays: payroll.attendanceSummary.presentDays,
        paidLeaveDays: payroll.attendanceSummary.paidLeaveDays,
        unpaidLeaveDays: payroll.attendanceSummary.unpaidLeaveDays,
        overtimeHours: payroll.attendanceSummary.overtimeHours,
        baseSalary: payroll.salaryBreakdown.baseSalary,
        configuredBaseSalary: payroll.salaryBreakdown.configuredBaseSalary,
        hra: payroll.salaryBreakdown.hra || 0,
        transport: payroll.salaryBreakdown.transport || 0,
        special: payroll.salaryBreakdown.special || 0,
        otherAllowance: payroll.salaryBreakdown.otherAllowance || 0,
        allowancesTotal: payroll.salaryBreakdown.allowancesTotal,
        overtimePay: payroll.salaryBreakdown.overtimePay,
        weeklyOffWorkPay: payroll.salaryBreakdown.weeklyOffWorkPay,
        travelAllowance: payroll.salaryBreakdown.travelAllowance || 0,
        overtimePayOverride: null,
        overtimeAdjustmentNote: null,
        overtimeAdjustedBy: null,
        overtimeAdjustedAt: null,
        grossSalary: payroll.salaryBreakdown.grossSalary,
        unpaidLeaveDeduction: payroll.deductions.unpaidLeaveDeduction || 0,
        hoursShortfallDeduction: payroll.deductions.hoursShortfallDeduction || 0,
        lateDeduction: payroll.deductions.lateDeduction || 0,
        breakDeduction: payroll.deductions.breakDeduction || 0,
        lunchDeduction: payroll.deductions.lunchDeduction || 0,
        pauseDeduction: payroll.deductions.pauseDeduction || 0,
        pfDeduction: payroll.deductions.pfDeduction || 0,
        esiDeduction: payroll.deductions.esiDeduction || 0,
        ptDeduction: payroll.deductions.ptDeduction || 0,
        statutoryDeductions: payroll.deductions.statutoryDeductions || 0,
        tdsDeduction,
        loanRecovery: payroll.deductions.loanRecovery || 0,
        deductionsTotal: deductionsWithTds,
        reimbursements: payroll.reimbursements || 0,
        shootSettlementBreakdown: payroll.approvedShootSettlements || [],
        travelAllowanceBreakdown: payroll.approvedTravelAllowances || [],
        dailyPayroll: payroll.dailyPayroll || [],
        netSalary: netAfterTds,
        status: heldEmployeeIds.has(emp.id) ? "ON_HOLD" : "PENDING_APPROVAL",
      };

      // The payslip and the claims it settles must land together — otherwise a
      // failure between them leaves claims reimbursed on paper but still open.
      const payslip = await prisma.$transaction(async (tx) => {
        const created = await tx.payslip.upsert({
          where: {
            employeeId_month_year: {
              employeeId: emp.id,
              month: m,
              year: y,
            },
          },
          update: payslipPayload,
          create: {
            organizationId,
            employeeId: emp.id,
            month: m,
            year: y,
            ...payslipPayload,
          },
        });

        if (payroll.approvedExpenses && payroll.approvedExpenses.length > 0) {
          const claimIds = payroll.approvedExpenses.map((exp) => exp.id);
          await tx.expenseClaim.updateMany({
            where: { id: { in: claimIds }, organizationId, payslipId: null },
            data: {
              payslipId: created.id,
              status: "PAID",
            },
          });
        }

        const settlementIds = payroll.approvedShootSettlements?.map((settlement) => settlement.id) || [];
        if (settlementIds.length) {
          await tx.shootSettlement.updateMany({ where: { id: { in: settlementIds }, organizationId, payrollStatus: "READY" }, data: { payrollStatus: "PROCESSED" } });
        }

        const shootTravelAllowanceIds = payroll.approvedTravelAllowances?.filter((request) => request.source === "SHOOT_SETTLEMENT").map((request) => request.id) || [];
        if (shootTravelAllowanceIds.length) {
          const linked = await tx.shootSettlement.updateMany({
            where: { id: { in: shootTravelAllowanceIds }, organizationId, status: "APPROVED", travelAllowancePayslipId: null },
            data: { travelAllowancePayslipId: created.id },
          });
          if (linked.count !== shootTravelAllowanceIds.length) {
            throw Object.assign(new Error("A shoot travel allowance was already linked to another payslip; refresh payroll and try again."), { statusCode: 409 });
          }
        }
        const locationTravelRequestIds = payroll.approvedTravelAllowances?.filter((request) => request.source !== "SHOOT_SETTLEMENT").map((request) => request.id) || [];
        if (locationTravelRequestIds.length) {
          const linked = await tx.travelAllowanceRequest.updateMany({
            where: { id: { in: locationTravelRequestIds }, organizationId, status: "APPROVED", payslipId: null },
            data: { payslipId: created.id },
          });
          if (linked.count !== locationTravelRequestIds.length) {
            throw Object.assign(new Error("A travel allowance request was already linked to another payslip; regenerate after refreshing payroll."), { statusCode: 409 });
          }
        }

        if (payroll.attendanceSummary?.overtimeAllocation?.id) {
          await tx.overtimeAllocation.updateMany({
            where: { id: payroll.attendanceSummary.overtimeAllocation.id, organizationId, status: "APPROVED" },
            data: { lockedAt: new Date() },
          });
        }

        const loanService = require("./loan.service");
        await loanService.recoverForPayroll({
          organizationId,
          employeeId: emp.id,
          month: m,
          year: y,
          payslipId: created.id,
          commit: true,
          tx,
        });

        return created;
      });

      generated.push(payslip);
      if (onProgress && employees.length > 0) {
        await onProgress(70 + Math.round(((index + 1) / employees.length) * 30));
      }
    }

    return {
      month: m,
      year: y,
      totalGenerated: generated.length,
      totalSkipped: skipped.length,
      skipped,
      payslips: generated,
    };
  }

  /**
   * 5. Get organization payslips with filters
   */
  async getPayslips(organizationId, query = {}) {
    const { month, year, employeeId, branchId, status } = query;
    const where = { organizationId };
    const policy = await policyService.getPolicy(organizationId);

    if (month) where.month = parseInt(month);
    if (year) where.year = parseInt(year);
    if (employeeId) where.employeeId = employeeId;
    if (branchId && branchId !== "ALL") where.employee = { ...(where.employee || {}), branchId };
    if (query.departmentId && query.departmentId !== "ALL") where.employee = { ...(where.employee || {}), departmentId: query.departmentId };
    if (status && status !== "ALL") where.status = status;

    const rows = await prisma.payslip.findMany({
      where,
      include: {
        employee: {
          select: {
            id: true,
            branchId: true,
            departmentId: true,
            firstName: true,
            lastName: true,
            employeeCode: true,
            dateOfJoining: true,
            // Keep the configured monthly basic available to the payroll list.
            // `payslip.baseSalary` is the payable (joining-date prorated) amount.
            salaryStructure: { select: { baseSalary: true, updatedAt: true } },
            department: { select: { id: true, name: true } },
            branch: { select: { id: true, name: true } },
          },
        },
        expenses: {
          select: {
            id: true,
            title: true,
            category: true,
            amount: true,
            date: true,
            receiptUrl: true,
          },
        },
      },
      orderBy: [{ year: "desc" }, { month: "desc" }],
    });

    // Hide any legacy payslip that was created before the joining-date guard
    // was introduced. This keeps payroll screens and exports correct while
    // preserving the database record for an auditable correction workflow.
    const visibleRows = rows.filter((payslip) => {
      if (!payslip.employee?.dateOfJoining) return true;
      const periodEnd = payslip.periodEnd || getPayrollPeriod(
        payslip.month,
        payslip.year,
        policy.payrollCycleStartDay,
        policy.payrollCycleEndDay,
      ).end;
      return new Date(payslip.employee.dateOfJoining).getTime() <= new Date(periodEnd).getTime();
    });

    // Repayments are period-scoped ledger records, not current loan status.
    // This keeps CLOSED loans and regenerated payslips visible without mixing
    // another month or organization into the response.
    if (prisma.loanRepayment?.findMany && visibleRows.length) {
      const employeeIds = visibleRows.map((row) => row.employeeId);
      const periods = Array.from(new Map(visibleRows.map((row) => [`${row.month}:${row.year}`, { month: row.month, year: row.year }])).values());
      const repayments = await prisma.loanRepayment.findMany({
        where: { organizationId, employeeId: { in: employeeIds }, source: "PAYROLL", OR: periods },
        include: { loan: { select: { id: true, amount: true, monthlyRecovery: true, outstanding: true, status: true } } },
      });
      const repaymentsByKey = new Map();
      for (const repayment of repayments) {
        const key = `${repayment.employeeId}:${repayment.month}:${repayment.year}`;
        const list = repaymentsByKey.get(key) || [];
        list.push({
          repaymentId: repayment.id,
          loanId: repayment.loanId,
          amount: Number(repayment.amount || 0),
          approvedAmount: Number(repayment.loan?.amount || 0),
          monthlyRecovery: Number(repayment.loan?.monthlyRecovery || 0),
          outstanding: Number(repayment.loan?.outstanding || 0),
          loanStatus: repayment.loan?.status || "CLOSED",
          payslipId: repayment.payslipId,
        });
        repaymentsByKey.set(key, list);
      }
      return visibleRows.map((row) => ({
        ...row,
        configuredBaseSalary: monthlyBasicForSlip(row, row.employee?.salaryStructure, row.employee?.dateOfJoining),
        loanRecoveryDetails: repaymentsByKey.get(`${row.employeeId}:${row.month}:${row.year}`) || [],
      }));
    }
    return visibleRows.map((row) => ({
      ...row,
      configuredBaseSalary: monthlyBasicForSlip(row, row.employee?.salaryStructure, row.employee?.dateOfJoining),
    }));
  }

  /** Generates the filtered payroll table as a real downloadable PDF. */
  async getPayrollExportPdf(organizationId, query = {}) {
    const rows = await this.getPayslips(organizationId, query);
    const PDFDocument = require("pdfkit");
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 24, info: { Title: "Payroll report", Author: "Clocked" } });
    const chunks = [];
    const pdfBuffer = await new Promise((resolve, reject) => {
      doc.on("data", (chunk) => chunks.push(chunk));
      doc.on("end", () => resolve(Buffer.concat(chunks)));
      doc.on("error", reject);

      // PDFKit's built-in Helvetica font does not contain the rupee glyph.
      // Use an ASCII currency prefix so exported values render reliably.
      const money = (value) => `INR ${Number(value || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
      const columns = [
        ["Employee", 125], ["Code", 52], ["Branch", 78], ["Month", 40], ["Basic", 64],
        ["Gross", 64], ["Late", 50], ["Pause", 50], ["LOP", 50], ["Deductions", 68], ["Net take-home", 72], ["Status", 65],
      ];
      const values = (slip) => [
        `${slip.employee?.firstName || ""} ${slip.employee?.lastName || ""}`.trim() || "Employee",
        slip.employee?.employeeCode || "",
        slip.employee?.branch?.name || "Unassigned",
        `${slip.month}/${slip.year}`,
        slip.configuredBaseSalary == null ? "-" : money(slip.configuredBaseSalary),
        money(slip.grossSalary),
        money(slip.lateDeduction),
        money(slip.pauseDeduction ?? slip.breakDeduction),
        money(slip.unpaidLeaveDeduction ?? slip.lopDeduction),
        money(slip.deductionsTotal ?? slip.totalDeductions),
        money(slip.netSalary),
        String(slip.status || "").replaceAll("_", " "),
      ];
      const drawHeader = (y) => {
        const startX = doc.page.margins.left;
        const tableWidth = columns.reduce((sum, [, width]) => sum + width, 0);
        doc.fillColor("#eef2ff").rect(startX, y, tableWidth, 22).fill();
        let x = startX;
        doc.font("Helvetica-Bold").fontSize(7).fillColor("#3730a3");
        columns.forEach(([label, width]) => { doc.text(label, x + 4, y + 7, { width: width - 8, ellipsis: true }); x += width; });
        return y + 22;
      };
      const drawTable = () => {
        const startX = doc.page.margins.left;
        const tableWidth = columns.reduce((sum, [, width]) => sum + width, 0);
        let y = drawHeader(92);
        let x = startX;
        doc.font("Helvetica").fontSize(7);
        rows.forEach((slip, index) => {
          if (y > doc.page.height - 36) { doc.addPage(); y = drawHeader(30); }
          if (index % 2 === 0) doc.fillColor("#f8fafc").rect(startX, y, tableWidth, 20).fill();
          x = startX;
          const cells = values(slip);
          cells.forEach((cell, cellIndex) => {
            const width = columns[cellIndex][1];
            doc.fillColor("#0f172a").text(String(cell), x + 4, y + 6, { width: width - 8, ellipsis: true, lineBreak: false });
            x += width;
          });
          y += 20;
        });
      };

      const month = query.month || rows[0]?.month || "";
      const year = query.year || rows[0]?.year || "";
      doc.font("Helvetica-Bold").fontSize(18).fillColor("#0f172a").text("Payroll report", 24, 26);
      doc.font("Helvetica").fontSize(9).fillColor("#64748b").text(`Period: ${month}/${year}  -  ${rows.length} employee${rows.length === 1 ? "" : "s"}`, 24, 52);
      drawTable();
      doc.end();
    });
    return { pdfBuffer, count: rows.length };
  }

  /**
   * 6. Get personal payslips for logged-in employee
   */
  async getMyPayslips(userId, organizationId) {
    const employee = await prisma.employee.findFirst({
      where: { userId, organizationId },
      select: { id: true, dateOfJoining: true, salaryStructure: { select: { baseSalary: true, updatedAt: true } } },
    });

    if (!employee) return [];

    const payslips = await prisma.payslip.findMany({
      take: 120, // safety cap: a person's own history can grow for years
      // Employees must not see payroll until it has actually been disbursed.
      // The same rule is enforced again on details/PDF access below.
      where: { employeeId: employee.id, organizationId, status: "DISBURSED" },
      include: {
        expenses: {
          select: {
            id: true,
            title: true,
            category: true,
            amount: true,
            date: true,
            receiptUrl: true,
          },
        },
      },
      orderBy: [{ year: "desc" }, { month: "desc" }],
    });
    return payslips.map((row) => ({ ...row, configuredBaseSalary: monthlyBasicForSlip(row, employee.salaryStructure, employee.dateOfJoining) }));
  }

  /**
   * 7. Payroll Approval Workflow: Approve Batch
   */
  async approvePayrollBatch(organizationId, month, year, adminUserId, remarks) {
    const m = parseInt(month);
    const y = parseInt(year);

    const updated = await prisma.payslip.updateMany({
      where: {
        organizationId,
        month: m,
        year: y,
        status: { in: ["DRAFT", "PENDING_APPROVAL"] },
      },
      data: {
        status: "APPROVED",
        approvedBy: adminUserId,
        approvedAt: new Date(),
        remarks: remarks || "Batch approved by authorized HR Admin",
      },
    });

    return {
      month: m,
      year: y,
      approvedCount: updated.count,
      status: "APPROVED",
    };
  }

  /**
   * 8. Payroll Approval Workflow: Mark Disbursed / Paid
   */
  async disbursePayrollBatch(organizationId, month, year, adminUserId, remarks) {
    const m = parseInt(month);
    const y = parseInt(year);
    // Stamps this run, so only the payslips it releases are notified.
    const disbursedAt = new Date();

    const updated = await prisma.payslip.updateMany({
      where: {
        organizationId,
        month: m,
        year: y,
        status: "APPROVED",
      },
      data: {
        status: "DISBURSED",
        disbursedAt,
        remarks: remarks || "Disbursed via corporate banking payroll channel",
      },
    });

    if (updated.count > 0) {
      const disbursedSlips = await prisma.payslip.findMany({
        where: { organizationId, month: m, year: y, status: "DISBURSED" },
        select: { id: true },
      });
      await markTravelAllowancesPaid(organizationId, disbursedSlips.map((slip) => slip.id), adminUserId);
    }

    // Asynchronously dispatch Email & WhatsApp notifications to all employees in disbursed batch
    if (updated.count > 0) {
      prisma.payslip
        .findMany({
          where: { organizationId, month: m, year: y, status: "DISBURSED", disbursedAt },
          include: {
            employee: {
              include: {
                user: { select: { email: true } },
                organization: { select: { name: true, logoUrl: true, logoStorageKey: true } },
              },
            },
          },
        })
        .then((slips) => {
          for (const slip of slips) {
            const empName = `${slip.employee.firstName} ${slip.employee.lastName || ""}`.trim();
            const email = slip.employee.user?.email;
            const phone = slip.employee.phone;

            if (email) {
              emailService
                .sendPayslipDisbursedEmail(email, empName, {
                  month: m,
                  year: y,
                  netSalary: Number(slip.netSalary),
                  grossSalary: Number(slip.grossSalary),
                  deductionsTotal: Number(slip.deductionsTotal),
                  workingDays: slip.workingDays,
                  presentDays: slip.presentDays,
                  companyName: slip.employee.organization?.name,
                  companyLogoUrl: emailLogoUrl(slip.employee.organization),
                  profileImageUrl: emailAvatarUrl(slip.employee),
                })
                .catch((e) => console.warn(`[PayrollNotification:Email] Error for ${email}:`, e.message));
            }

            if (phone) {
              whatsappService
                .sendPayslipDisbursedWhatsApp(phone, empName, {
                  month: m,
                  year: y,
                  netSalary: Number(slip.netSalary),
                })
                .catch((e) => console.warn(`[PayrollNotification:WhatsApp] Error for ${phone}:`, e.message));
            }
          }
        })
        .catch((e) => console.warn("[PayrollNotification] Batch notification error:", e.message));
    }

    return {
      month: m,
      year: y,
      disbursedCount: updated.count,
      status: "DISBURSED",
    };
  }

  /** Mark one approved payslip as disbursed and notify that employee. */
  async disburseIndividualPayslip(organizationId, payslipId, adminUserId, remarks) {
    const existing = await prisma.payslip.findFirst({
      where: { id: payslipId, organizationId },
      include: {
        employee: {
          include: {
            user: { select: { email: true } },
            organization: { select: { name: true, logoUrl: true, logoStorageKey: true } },
          },
        },
      },
    });

    if (!existing) {
      const error = new Error("Payslip not found");
      error.statusCode = 404;
      throw error;
    }
    if (existing.status !== "APPROVED") {
      const error = new Error(`Only approved payslips can be distributed. Current status: ${existing.status}.`);
      error.statusCode = 409;
      throw error;
    }

    const payslip = await prisma.payslip.update({
      where: { id: payslipId },
      data: {
        status: "DISBURSED",
        disbursedAt: new Date(),
        remarks: remarks || "Distributed individually via payroll",
      },
    });
    await markTravelAllowancesPaid(organizationId, [payslipId], adminUserId);

    const empName = `${existing.employee.firstName} ${existing.employee.lastName || ""}`.trim();
    const email = existing.employee.user?.email;
    const phone = existing.employee.phone;
    if (email) {
      emailService.sendPayslipDisbursedEmail(email, empName, {
        month: existing.month,
        year: existing.year,
        netSalary: Number(existing.netSalary),
        grossSalary: Number(existing.grossSalary),
        deductionsTotal: Number(existing.deductionsTotal),
        workingDays: existing.workingDays,
        presentDays: existing.presentDays,
        companyName: existing.employee.organization?.name,
        companyLogoUrl: emailLogoUrl(existing.employee.organization),
        profileImageUrl: emailAvatarUrl(existing.employee),
      }).catch((error) => console.warn(`[PayrollNotification:Email] Error for ${email}:`, error.message));
    }
    if (phone) {
      whatsappService.sendPayslipDisbursedWhatsApp(phone, empName, {
        month: existing.month,
        year: existing.year,
        netSalary: Number(existing.netSalary),
      }).catch((error) => console.warn(`[PayrollNotification:WhatsApp] Error for ${phone}:`, error.message));
    }

    return payslip;
  }

  /**
   * 9. Update Individual Payslip Status
   */
  async updatePayslipStatus(organizationId, payslipId, status, adminUserId, remarks) {
    const validStatuses = Object.keys(STATUS_TRANSITIONS);
    if (!validStatuses.includes(status)) {
      const err = new Error(`Invalid status. Must be one of: ${validStatuses.join(", ")}`);
      err.statusCode = 400;
      throw err;
    }

    // Scope by organization so a payslip id from another tenant cannot be touched.
    const existing = await prisma.payslip.findFirst({
      where: { id: payslipId, organizationId },
      select: { id: true, status: true },
    });

    if (!existing) {
      const err = new Error("Payslip not found");
      err.statusCode = 404;
      throw err;
    }

    const allowed = STATUS_TRANSITIONS[existing.status] || [];
    if (existing.status !== status && !allowed.includes(status)) {
      const err = new Error(
        `Cannot move a payslip from ${existing.status} to ${status}.` +
          (allowed.length ? ` Allowed: ${allowed.join(", ")}.` : " This status is final.")
      );
      err.statusCode = 409;
      throw err;
    }

    const data = { status, remarks };
    if (status === "APPROVED") {
      data.approvedBy = adminUserId;
      data.approvedAt = new Date();
    } else if (status === "DISBURSED") {
      data.disbursedAt = new Date();
    }

    return await prisma.$transaction(async (tx) => {
      if (status === "REJECTED") {
        await tx.expenseClaim.updateMany({
          where: { organizationId, payslipId },
          data: { payslipId: null, status: "APPROVED" },
        });
        await tx.travelAllowanceRequest?.updateMany?.({
          where: { organizationId, payslipId, status: "APPROVED" },
          data: { payslipId: null },
        });
        await tx.shootSettlement?.updateMany?.({
          where: { organizationId, travelAllowancePayslipId: payslipId, status: "APPROVED" },
          data: { travelAllowancePayslipId: null },
        });
      }

      const updated = await tx.payslip.update({
        where: { id: payslipId },
        data,
      });
      if (status === "DISBURSED" && tx.travelAllowanceRequest?.findMany) {
        const requests = await tx.travelAllowanceRequest.findMany({ where: { organizationId, payslipId, status: "APPROVED" }, select: { id: true } });
        if (requests.length) {
          await tx.travelAllowanceRequest.updateMany({ where: { id: { in: requests.map((row) => row.id) }, organizationId, status: "APPROVED" }, data: { status: "PAID", paidAt: new Date() } });
          if (tx.travelAllowanceReview?.createMany) await tx.travelAllowanceReview.createMany({ data: requests.map((row) => ({ requestId: row.id, actorId: adminUserId || "SYSTEM", action: "PAID", note: "Included in a disbursed payslip" })) });
        }
      }
      return updated;
    });
  }

  /** Adjust only the final OT payout before payroll approval; attendance and OT minutes stay unchanged. */
  async updatePayslipOvertimeAmount(organizationId, payslipId, adminUserId, rawHours, rawAmount, reason) {
    const overtimeHours = Number(rawHours);
    const overtimePay = Number(rawAmount);
    const note = String(reason || "").trim();
    if (!Number.isFinite(overtimeHours) || overtimeHours < 0 || overtimeHours > 744) {
      const error = new Error("Final overtime hours must be a valid number from 0 to 744");
      error.statusCode = 400;
      throw error;
    }
    if (!Number.isFinite(overtimePay) || overtimePay < 0 || overtimePay > 100000000) {
      const error = new Error("Final overtime amount must be a valid amount of 0 or more");
      error.statusCode = 400;
      throw error;
    }
    if (note.length < 3 || note.length > 1000) {
      const error = new Error("A reason is required for the overtime amount adjustment");
      error.statusCode = 400;
      throw error;
    }
    const existing = await prisma.payslip.findFirst({ where: { id: payslipId, organizationId } });
    if (!existing) {
      const error = new Error("Payslip not found");
      error.statusCode = 404;
      throw error;
    }
    if (["APPROVED", "DISBURSED", "PAID"].includes(String(existing.status))) {
      const error = new Error("Final overtime amount cannot be changed after payroll approval or disbursement");
      error.statusCode = 409;
      throw error;
    }

    const amount = money.round(overtimePay);
    // Keep the same salary equation used when the payslip was generated.
    // `deductionsTotal` already includes loan recovery in generated payslips,
    // even though loanRecovery is also retained as a separate display field;
    // subtracting it again here would reduce take-home pay twice.
    const allowancesTotal = existing.allowancesTotal != null
      ? existing.allowancesTotal
      : money.sum(existing.hra, existing.transport, existing.special, existing.otherAllowance);
    const grossSalary = money.sum(existing.baseSalary, allowancesTotal, amount, existing.weeklyOffWorkPay || 0, existing.travelAllowance || 0);
    const netSalary = money.atLeastZero(
      money.sum(money.subtract(grossSalary, existing.deductionsTotal), existing.reimbursements),
    );
    return prisma.payslip.update({
      where: { id: payslipId },
      data: {
        overtimePay: amount,
        overtimeHours: money.round(overtimeHours),
        overtimePayOverride: amount,
        overtimeAdjustmentNote: note,
        overtimeAdjustedBy: adminUserId,
        overtimeAdjustedAt: new Date(),
        grossSalary,
        netSalary,
      },
      include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } },
    });
  }

  /**
   * Year-to-date totals for the financial year (April to March) up to and including this payslip.
   * Earlier months count when they are pending approval, approved or disbursed; the current payslip always counts.
   */
  async _computePayslipYtd(organizationId, payslip, earnings, deductions, gross) {
    const fyStartYear = payslip.month >= 4 ? payslip.year : payslip.year - 1;
    const startIndex = fyStartYear * 12 + 4;
    const currentIndex = payslip.year * 12 + payslip.month;
    const earlier = prisma.payslip?.findMany
      ? await prisma.payslip.findMany({
          where: { organizationId, employeeId: payslip.employeeId, year: { in: [fyStartYear, fyStartYear + 1] }, status: { in: ["PENDING_APPROVAL", "APPROVED", "DISBURSED"] } },
          select: YTD_SELECT,
        })
      : [];
    const rows = earlier.filter((row) => {
      const index = row.year * 12 + row.month;
      return index >= startIndex && index < currentIndex;
    });
    rows.push(payslip);
    const sum = (field) => money.round(rows.reduce((total, row) => total + Number(row[field] || 0), 0));
    const rowGross = (row) => Number(row.grossSalary || (Number(row.baseSalary || 0) + Number(row.allowancesTotal || 0) + Number(row.overtimePay || 0) + Number(row.weeklyOffWorkPay || 0) + Number(row.travelAllowance || 0)));
    for (const line of earnings) {
      const field = ytdFieldFor(line, EARNING_YTD_FIELDS, { "Overtime Pay": "overtimePay" });
      line.ytd = field ? sum(field) : Number(line.amount);
    }
    for (const line of deductions) {
      const field = ytdFieldFor(line, DEDUCTION_YTD_FIELDS, { "Loss of Pay": "unpaidLeaveDeduction" });
      line.ytd = field ? sum(field) : Number(line.amount);
    }
    return {
      financialYear: `${fyStartYear}-${String(fyStartYear + 1).slice(-2)}`,
      months: rows.length,
      totals: {
        grossSalary: money.round(rows.reduce((total, row) => total + (row === payslip ? gross : rowGross(row)), 0)),
        totalDeductions: sum("deductionsTotal"),
        netSalary: sum("netSalary"),
      },
    };
  }

  /**
   * 10. Get Detailed Payslip with Company Letterhead, Bank Info & Amount in Words for PDF
   */
  async getPayslipDetails(organizationId, payslipId, restrictToEmployeeId = null) {
    const payslip = await prisma.payslip.findFirst({
      where: {
        id: payslipId,
        organizationId,
        ...(restrictToEmployeeId ? { employeeId: restrictToEmployeeId } : {}),
        ...(restrictToEmployeeId ? { status: "DISBURSED" } : {}),
      },
      include: {
        organization: {
          select: { id: true, name: true, email: true, phone: true, logoUrl: true, createdAt: true },
        },
        employee: {
          include: {
            user: { select: { email: true } },
            department: { select: { name: true } },
            branch: { select: { name: true, address: true } },
            salaryStructure: { select: { baseSalary: true, updatedAt: true } },
          },
        },
      },
    });

    if (!payslip) {
      const error = new Error("Payslip not found");
      error.statusCode = 404;
      throw error;
    }

    const monthNames = [
      "January", "February", "March", "April", "May", "June",
      "July", "August", "September", "October", "November", "December"
    ];
    const monthName = monthNames[payslip.month - 1];

    const gross = Number(payslip.grossSalary || (Number(payslip.baseSalary) + Number(payslip.allowancesTotal) + Number(payslip.overtimePay) + Number(payslip.weeklyOffWorkPay || 0) + Number(payslip.travelAllowance || 0)));
    const net = Number(payslip.netSalary);

    const storedTemplate = await prisma.payslipTemplate.findUnique({
      where: { organizationId },
    });
    const template = storedTemplate
      ? {
          ...storedTemplate,
          logoUrl: await resolveStoredAssetUrl(storedTemplate.logoUrl, organizationId),
          signatureImageUrl: await resolveStoredAssetUrl(storedTemplate.signatureImageUrl, organizationId),
        }
      : null;

    const companyDisplayName = template?.companyName || payslip.organization.name || "Clocked Enterprise";
    const companyDisplayAddress = template?.addressLine1
      ? `${template.addressLine1}${template.addressLine2 ? ", " + template.addressLine2 : ""}`
      : (payslip.employee.branch?.address || "Corporate Headquarters, Cyber City, Phase II");

    const dailyRate = payslip.dailyPayroll?.[0]?.perDaySalary ?? money.divide(
      payslip.configuredBaseSalary ?? payslip.baseSalary, payslip.workingDays,
    );
    const hourlyRate = Math.round((dailyRate / 8) * 100) / 100;

    const earnings = [
      { label: "Earned Basic (before deductions)", amount: Number(payslip.baseSalary), category: "BASIC" },
      { label: "House Rent Allowance (HRA)", amount: Number(payslip.hra || 0), category: "ALLOWANCE" },
      { label: "Transport Allowance", amount: Number(payslip.transport || 0), category: "ALLOWANCE" },
      { label: "Special Allowance", amount: Number(payslip.special || 0), category: "ALLOWANCE" },
      ...(Number(payslip.otherAllowance || 0) > 0 ? [{ label: "Other Allowance", amount: Number(payslip.otherAllowance), category: "ALLOWANCE" }] : []),
      ...(Number(payslip.overtimePay || 0) > 0 ? [{ label: `Overtime Pay (${payslip.overtimeHours} hrs)`, amount: Number(payslip.overtimePay), category: "OVERTIME" }] : []),
      ...(Number(payslip.weeklyOffWorkPay || 0) > 0 ? [{ label: "Weekly-off Work Pay", amount: Number(payslip.weeklyOffWorkPay), category: "WEEKLY_OFF_WORK" }] : []),
      ...(Number(payslip.travelAllowance || 0) > 0 ? [{ label: "Location-based Travel Allowance", amount: Number(payslip.travelAllowance), category: "TRAVEL_ALLOWANCE" }] : []),
      ...(Number(payslip.reimbursements || 0) > 0 ? [{ label: "Approved Expense Reimbursements", amount: Number(payslip.reimbursements), category: "REIMBURSEMENT" }] : []),
    ];

    const deductions = [
      ...(Number(payslip.unpaidLeaveDeduction || 0) > 0 ? [{
        label: `Loss of Pay (Unpaid Leave - ${payslip.unpaidLeaveDays} days)`,
        amount: Number(payslip.unpaidLeaveDeduction),
        category: "ATTENDANCE_LEAVE",
        days: Number(payslip.unpaidLeaveDays),
        ratePerDay: dailyRate,
        explanation: `${payslip.unpaidLeaveDays} absent/unpaid day(s) deducted at INR ${dailyRate}/day`,
      }] : []),
      ...(Number(payslip.lateDeduction || 0) > 0 ? [{
        label: "Late Arrival Deduction",
        amount: Number(payslip.lateDeduction),
        category: "ATTENDANCE_LATE",
        explanation: "Deduction for late arrival(s) exceeding grace policy",
      }] : []),
      ...(Number(payslip.hoursShortfallDeduction || 0) > 0 ? [{
        label: "Short Working Hours Deduction",
        amount: Number(payslip.hoursShortfallDeduction),
        category: "ATTENDANCE_HOURS",
        explanation: "Productive hours below the assigned shift target were deducted proportionally.",
      }] : []),
      ...(Number(payslip.permissionDeduction || 0) > 0 ? [{
        label: "Permission / Excess Hours Deduction",
        amount: Number(payslip.permissionDeduction),
        category: "ATTENDANCE_HOURS",
        explanation: `Permission hours beyond monthly allowance deducted at INR ${hourlyRate}/hr`,
      }] : []),
      ...(Number(payslip.breakDeduction || 0) > 0 ? [{
        label: "Extra Break Deduction",
        amount: Number(payslip.breakDeduction),
        category: "ATTENDANCE_PAUSE",
        explanation: "Additional break time beyond the shift allowance and configured grace period.",
      }] : []),
      ...(Number(payslip.lunchDeduction || 0) > 0 ? [{
        label: "Extra Lunch Deduction",
        amount: Number(payslip.lunchDeduction),
        category: "ATTENDANCE_PAUSE",
        explanation: "Additional lunch time beyond the shift allowance and configured grace period.",
      }] : []),
      ...(Number(payslip.pfDeduction || 0) > 0 ? [{
        label: "Provident Fund (PF)",
        amount: Number(payslip.pfDeduction),
        category: "STATUTORY",
      }] : []),
      ...(Number(payslip.esiDeduction || 0) > 0 ? [{
        label: "Employee State Insurance (ESI)",
        amount: Number(payslip.esiDeduction),
        category: "STATUTORY",
      }] : []),
      ...(Number(payslip.ptDeduction || 0) > 0 ? [{
        label: "Professional Tax (PT)",
        amount: Number(payslip.ptDeduction),
        category: "STATUTORY",
      }] : []),
      ...(Number(payslip.tdsDeduction || 0) > 0 ? [{
        label: "Tax Deducted at Source (TDS)",
        amount: Number(payslip.tdsDeduction),
        category: "STATUTORY",
      }] : []),
      ...(Number(payslip.loanRecovery || 0) > 0 ? [{
        label: "Loan / Advance Recovery",
        amount: Number(payslip.loanRecovery),
        category: "FINANCIAL",
      }] : []),
    ];

    const ytd = await this._computePayslipYtd(organizationId, payslip, earnings, deductions, gross);

    const loanRecoveryDetails = prisma.loanRepayment?.findMany
      ? (await prisma.loanRepayment.findMany({
          where: { organizationId, employeeId: payslip.employeeId, month: payslip.month, year: payslip.year, source: "PAYROLL" },
          include: { loan: { select: { id: true, amount: true, monthlyRecovery: true, outstanding: true, status: true } } },
        })).map((repayment) => ({
          repaymentId: repayment.id,
          loanId: repayment.loanId,
          amount: Number(repayment.amount || 0),
          approvedAmount: Number(repayment.loan?.amount || 0),
          monthlyRecovery: Number(repayment.loan?.monthlyRecovery || 0),
          outstanding: Number(repayment.loan?.outstanding || 0),
          loanStatus: repayment.loan?.status || "CLOSED",
          payslipId: repayment.payslipId,
        }))
      : [];

    return {
      payslipId: payslip.id,
      referenceNo: `WP-PAY-${payslip.year}-${String(payslip.month).padStart(2, "0")}-${payslip.employee.employeeCode}`,
      template: template || null,
      period: {
        month: payslip.month,
        monthName,
        year: payslip.year,
        periodLabel: `${monthName} ${payslip.year}`,
      },
      organization: {
        name: companyDisplayName,
        address: companyDisplayAddress,
        logoUrl: template?.logoUrl || await resolveStoredAssetUrl(payslip.organization.logoUrl, organizationId),
        taxIdentifierLabel: template?.taxIdentifierLabel || "CIN / GSTIN",
        taxIdentifierValue: template?.taxIdentifierValue || null,
        contactEmail: template?.contactEmail || payslip.organization.email,
        contactPhone: template?.contactPhone || payslip.organization.phone,
      },
      employee: {
        id: payslip.employee.id,
        name: `${payslip.employee.firstName} ${payslip.employee.lastName || ""}`.trim(),
        employeeCode: payslip.employee.employeeCode,
        designation: payslip.employee.designation || "Staff Professional",
        department: payslip.employee.department?.name || "General",
        branch: payslip.employee.branch?.name || "Main Campus",
        email: payslip.employee.user?.email || "N/A",
        phone: payslip.employee.phone || "N/A",
        dateOfJoining: payslip.employee.dateOfJoining ? payslip.employee.dateOfJoining.toISOString().split("T")[0] : "N/A",
        panNumber: payslip.employee.panNumber || null,
        uanNumber: payslip.employee.uanNumber || null,
        esiNumber: payslip.employee.esiNumber || null,
        bankName: payslip.employee.bankName || null,
        accountNumber: payslip.employee.bankAccountNumber
          ? maskAccount(payslip.employee.bankAccountNumber)
          : null,
        ifscCode: payslip.employee.bankIfsc || null,
      },
      attendance: {
        workingDays: payslip.workingDays,
        presentDays: Number(payslip.presentDays),
        halfDays: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.filter((row) => ["HALF_DAY", "PAID_HALF_DAY_LEAVE", "UNPAID_HALF_DAY_LEAVE"].includes(row.status)).length : 0,
        paidLeaveDays: Number(payslip.paidLeaveDays),
        unpaidLeaveDays: Number(payslip.unpaidLeaveDays),
        holidayDays: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.filter((row) => row.status === "HOLIDAY" || row.status === "WEEK_OFF").length : 0,
        lopDeduction: Number(payslip.unpaidLeaveDeduction || 0),
        hoursShortfallDeduction: Number(payslip.hoursShortfallDeduction || 0),
        shortfallMinutes: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.reduce((sum, row) => sum + Number(row.shortfallMinutes || 0), 0) : 0,
        shortHoursDays: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.filter((row) => Number(row.shortfallMinutes || 0) > 0).length : 0,
        overtimeHours: Number(payslip.overtimeHours),
        overtimeMinutes: Math.round(Number(payslip.overtimeHours || 0) * 60),
        overtimePay: Number(payslip.overtimePay || 0),
        lateCount: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.filter((row) => row.status === "LATE").length : 0,
        lateMinutes: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.reduce((sum, row) => sum + Number(row.lateMinutes || 0), 0) : 0,
        lateDeduction: Number(payslip.lateDeduction || 0),
        breakDeduction: Number(payslip.breakDeduction || 0),
        lunchDeduction: Number(payslip.lunchDeduction || 0),
        pauseDeduction: Number(payslip.pauseDeduction || 0),
        breakDeductionMethod: Array.isArray(payslip.dailyPayroll) ? (payslip.dailyPayroll.find((row) => row.breakDeductionMethod)?.breakDeductionMethod || "HOURLY_RATE") : "HOURLY_RATE",
        lunchDeductionMethod: Array.isArray(payslip.dailyPayroll) ? (payslip.dailyPayroll.find((row) => row.lunchDeductionMethod)?.lunchDeductionMethod || "HOURLY_RATE") : "HOURLY_RATE",
        halfDaySalaryMode: Array.isArray(payslip.dailyPayroll) ? (payslip.dailyPayroll.find((row) => row.halfDaySalaryMode)?.halfDaySalaryMode || "HALF_DAY_RATE") : "HALF_DAY_RATE",
        halfDayDeduction: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll.reduce((sum, row) => sum + Number(row.halfDayDeduction || 0), 0) : 0,
        permissionDeduction: Number(payslip.permissionDeduction || 0),
      },
      shootSettlements: Array.isArray(payslip.shootSettlementBreakdown) ? payslip.shootSettlementBreakdown : [],
      travelAllowances: Array.isArray(payslip.travelAllowanceBreakdown) ? payslip.travelAllowanceBreakdown : [],
      loanRecoveryDetails,
      dailyPayroll: Array.isArray(payslip.dailyPayroll) ? payslip.dailyPayroll : [],
      rates: {
        dailyRate,
        hourlyRate,
      },
      earnings,
      deductions,
      ytd,
      totals: {
        configuredBaseSalary: monthlyBasicForSlip(payslip, payslip.employee.salaryStructure, payslip.employee.dateOfJoining),
        baseSalary: Number(payslip.baseSalary),
        grossSalary: gross,
        reimbursements: Number(payslip.reimbursements || 0),
        totalEarnings: gross + Number(payslip.reimbursements || 0),
        totalDeductions: Number(payslip.deductionsTotal),
        netSalary: net,
        netSalaryInWords: `${this._convertNumberToWords(net)} Rupees Only`,
      },
      governance: {
        status: payslip.status,
        approvedBy: payslip.approvedBy || "System Administrator",
        approvedAt: payslip.approvedAt,
        disbursedAt: payslip.disbursedAt,
        remarks: payslip.remarks,
        generatedAt: payslip.createdAt,
      },
    };
  }

  /**
   * Generates official A4 Payslip PDF buffer for download
   */
  async getPayslipPdf(organizationId, payslipId, restrictToEmployeeId = null) {
    const details = await this.getPayslipDetails(organizationId, payslipId, restrictToEmployeeId);
    const { generatePayslipPdf } = require("./payslip-pdf.service");
    const pdfBuffer = await generatePayslipPdf(details);
    return { details, pdfBuffer };
  }

  /**
   * 11. Comprehensive Payroll Reports Engine (Departmental, Bank Advice, Statutory PF/ESI/PT)
   */
  async getPayrollReports(organizationId, month, year) {
    const m = parseInt(month);
    const y = parseInt(year);

    const payslips = await prisma.payslip.findMany({
      where: { organizationId, month: m, year: y },
      include: {
        employee: {
          include: {
            department: { select: { id: true, name: true } },
            branch: { select: { id: true, name: true } },
          },
        },
      },
    });

    // 1. Executive Summary
    const totalEmployees = payslips.length;
    let totalGross = 0;
    let totalNet = 0;
    let totalDeductions = 0;
    let totalOvertimePay = 0;
    let totalTravelAllowance = 0;
    let totalPf = 0;
    let totalEsi = 0;
    let totalPt = 0;

    // 2. Department Breakdown
    const deptMap = {};

    // 3. Bank Disbursement Advice
    const bankAdvice = [];

    payslips.forEach((p) => {
      const gross = Number(p.grossSalary || (Number(p.baseSalary) + Number(p.allowancesTotal) + Number(p.overtimePay) + Number(p.travelAllowance || 0)));
      const net = Number(p.netSalary);
      const deductions = Number(p.deductionsTotal);
      const ot = Number(p.overtimePay || 0);
      const travelAllowance = Number(p.travelAllowance || 0);
      const pf = Number(p.pfDeduction || 0);
      const esi = Number(p.esiDeduction || 0);
      const pt = Number(p.ptDeduction || 0);

      totalGross += gross;
      totalNet += net;
      totalDeductions += deductions;
      totalOvertimePay += ot;
      totalTravelAllowance += travelAllowance;
      totalPf += pf;
      totalEsi += esi;
      totalPt += pt;

      // Department aggregation
      const deptName = p.employee?.department?.name || "General Management";
      if (!deptMap[deptName]) {
        deptMap[deptName] = { department: deptName, employeeCount: 0, grossTotal: 0, netTotal: 0, travelAllowanceTotal: 0 };
      }
      deptMap[deptName].employeeCount += 1;
      deptMap[deptName].grossTotal += gross;
      deptMap[deptName].netTotal += net;
      deptMap[deptName].travelAllowanceTotal += travelAllowance;

      // Bank advice row
      bankAdvice.push({
        id: p.id,
        employeeCode: p.employee?.employeeCode,
        employeeName: `${p.employee?.firstName} ${p.employee?.lastName || ""}`.trim(),
        department: deptName,
        bankName: p.employee?.bankName || null,
        accountNumber: p.employee?.bankAccountNumber
          ? maskAccount(p.employee.bankAccountNumber)
          : null,
        ifsc: p.employee?.bankIfsc || null,
        grossSalary: gross,
        travelAllowance,
        deductionsTotal: deductions,
        netDisbursed: net,
        status: p.status,
      });
    });

    const departmentBreakdown = Object.values(deptMap);

    // Statutory Compliance Report (Employee + Employer liability)
    const employerPf = totalPf; // standard 1:1 match up to 12%
    const employerEsi = Math.round(totalGross * 0.0325); // standard employer 3.25%
    const statutoryCompliance = {
      pfEmployee: totalPf,
      pfEmployer: employerPf,
      pfTotal: totalPf + employerPf,
      esiEmployee: totalEsi,
      esiEmployer: employerEsi,
      esiTotal: totalEsi + employerEsi,
      professionalTax: totalPt,
      totalStatutoryLiability: totalPf + employerPf + totalEsi + employerEsi + totalPt,
    };

    return {
      period: { month: m, year: y },
      executiveSummary: {
        totalEmployees,
        totalGross: Math.round(totalGross),
        totalNet: Math.round(totalNet),
        totalDeductions: Math.round(totalDeductions),
        totalOvertimePay: Math.round(totalOvertimePay),
        totalTravelAllowance: Math.round(totalTravelAllowance),
        averageNetSalary: totalEmployees > 0 ? Math.round(totalNet / totalEmployees) : 0,
      },
      departmentBreakdown,
      statutoryCompliance,
      bankDisbursementAdvice: bankAdvice,
    };
  }

  /**
   * 12. Employee Salary History & Audit Trail Engine
   */
  async getEmployeeSalaryHistory(organizationId, employeeId) {
    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
      include: {
        salaryStructure: true,
        department: { select: { name: true } },
      },
    });

    if (!employee) {
      const error = new Error("Employee not found");
      error.statusCode = 404;
      throw error;
    }

    const revisions = await prisma.salaryRevision.findMany({
      where: { organizationId, employeeId },
      orderBy: { effectiveDate: "desc" },
    });

    const historicalPayslips = await prisma.payslip.findMany({
      where: { organizationId, employeeId },
      orderBy: [{ year: "desc" }, { month: "desc" }],
      take: 12,
    });

    return {
      employee: {
        id: employee.id,
        name: `${employee.firstName} ${employee.lastName || ""}`.trim(),
        employeeCode: employee.employeeCode,
        designation: employee.designation,
        department: employee.department?.name,
      },
      currentSalaryStructure: employee.salaryStructure,
      revisions,
      historicalPayslips,
    };
  }

  /**
   * 13. Record a New Salary Revision (Increment, Promotion, Appraisal)
   */
  async recordSalaryRevision(organizationId, data, adminUserId) {
    const {
      employeeId,
      annualCtc,
      monthlyCtc,
      baseSalary,
      hra = 0,
      transport = 0,
      transportAllowance,
      special,
      specialAllowance,
      otherAllowance = 0,
      pf = 0,
      esi = 0,
      professionalTax = 0,
      effectiveDate,
      revisionReason,
    } = data;

    if (!employeeId || !annualCtc || !baseSalary) {
      const error = new Error("employeeId, annualCtc, and baseSalary are required");
      error.statusCode = 400;
      throw error;
    }

    const currentStructure = await prisma.salaryStructure.findFirst({
      where: { organizationId, employeeId },
    });

    const prevAnnual = currentStructure?.annualCtc ? Number(currentStructure.annualCtc) : null;
    const newAnnual = Number(annualCtc);
    const hike = prevAnnual && prevAnnual > 0 ? Number((((newAnnual - prevAnnual) / prevAnnual) * 100).toFixed(2)) : null;

    const finalTransport = transport !== undefined ? transport : (transportAllowance || 0);
    // Keep the legacy `specialAllowance` alias working when callers do not
    // send the canonical `special` field. An explicit zero must still win.
    const finalSpecial = special !== undefined && special !== null && special !== ""
      ? special
      : (specialAllowance ?? 0);
    const finalMonthlyCtc = monthlyCtc ? Number(monthlyCtc) : Math.round(newAnnual / 12);

    // 1. Create SalaryRevision audit log
    const revision = await prisma.salaryRevision.create({
      data: {
        organizationId,
        employeeId,
        annualCtc: newAnnual,
        monthlyCtc: finalMonthlyCtc,
        baseSalary: Number(baseSalary),
        hra: Number(hra),
        transport: Number(finalTransport),
        special: Number(finalSpecial),
        otherAllowance: Number(otherAllowance),
        pf: Number(pf),
        esi: Number(esi),
        professionalTax: Number(professionalTax),
        effectiveDate: effectiveDate ? new Date(effectiveDate) : new Date(),
        revisionReason: revisionReason || "ANNUAL_APPRAISAL",
        hikePercentage: hike,
        previousAnnualCtc: prevAnnual,
        revisedByUserId: adminUserId,
      },
    });

    // 2. Update active SalaryStructure
    await this.upsertSalaryStructure(organizationId, {
      employeeId,
      annualCtc: newAnnual,
      monthlyCtc: finalMonthlyCtc,
      baseSalary,
      hra,
      transport: finalTransport,
      special: finalSpecial,
      otherAllowance,
      pf,
      esi,
      professionalTax,
    });

    return revision;
  }

  /**
   * Internal Helper: Convert currency number to formal English words
   */
  _convertNumberToWords(amount) {
    const num = Math.floor(Math.abs(amount));
    if (num === 0) return "Zero";

    const a = [
      "", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine",
      "Ten", "Eleven", "Twelve", "Thirteen", "Fourteen", "Fifteen", "Sixteen",
      "Seventeen", "Eighteen", "Nineteen"
    ];
    const b = ["", "", "Twenty", "Thirty", "Forty", "Fifty", "Sixty", "Seventy", "Eighty", "Ninety"];

    const formatHundreds = (n) => {
      let str = "";
      if (n > 99) {
        str += a[Math.floor(n / 100)] + " Hundred ";
        n %= 100;
      }
      if (n > 19) {
        str += b[Math.floor(n / 10)] + " " + a[n % 10];
      } else if (n > 0) {
        str += a[n];
      }
      return str.trim();
    };

    let result = "";
    const crores = Math.floor(num / 10000000);
    const lakhs = Math.floor((num % 10000000) / 100000);
    const thousands = Math.floor((num % 100000) / 1000);
    const remainder = num % 1000;

    if (crores > 0) result += `${formatHundreds(crores)} Crore `;
    if (lakhs > 0) result += `${formatHundreds(lakhs)} Lakh `;
    if (thousands > 0) result += `${formatHundreds(thousands)} Thousand `;
    if (remainder > 0) result += formatHundreds(remainder);

    return result.trim();
  }
}

module.exports = new PayrollService();
module.exports.buildDailyPayrollLedger = buildDailyPayrollLedger;
module.exports.buildOvertimeTotals = buildOvertimeTotals;
module.exports.productiveMinutesForShift = productiveMinutesForShift;
module.exports.periodFromJoiningDate = periodFromJoiningDate;
module.exports.payrollEmployeeWhere = payrollEmployeeWhere;

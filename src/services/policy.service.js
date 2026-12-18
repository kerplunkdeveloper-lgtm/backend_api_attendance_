const prisma = require("../config/database");
const { boundedNumber, normalizeWeeklyOffDays, workingDaysFromWeeklyOff } = require("../utils/policyValidation");
const { policySelect } = require("../utils/prismaSelects");
const { normalizeCycleDay, normalizeDayBasis } = require("../utils/payrollCycle");
const { normalizeTiers, rangesOverlap } = require("../utils/shortHoursPolicy");

const parsePolicyDate = (label, value) => {
  if (value === null || value === "") return null;
  if (value instanceof Date && Number.isFinite(value.getTime())) return new Date(Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate()));
  const input = String(value);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input)) {
    const error = new Error(`${label} must be a valid date in YYYY-MM-DD format.`);
    error.statusCode = 400;
    throw error;
  }
  const parsed = new Date(`${input}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== input) {
    const error = new Error(`${label} must be a valid date in YYYY-MM-DD format.`);
    error.statusCode = 400;
    throw error;
  }
  return parsed;
};

const policyDateKey = (value) => value ? new Date(value).toISOString().slice(0, 10) : null;

const DEFAULT_POLICY = {
  workingDaysPerMonth: 26,
  probationMonths: 3,
  monthlyPaidLeaveDays: 1,
  paidLeaveCarryForward: true,
  otCashPayoutEnabled: true,
  monthlyPermissionHours: 3,
  permissionRequiresProbation: true,
  leaveEligibilityActive: true,
  payrollCycleStartDay: 1,
  payrollCycleEndDay: 31,
  payrollDayBasis: "ACTUAL_DAYS",
  weeklyOffWorkMultiplier: 1,
  weeklyOffWorkCountsAsOvertime: false,
  halfDayThresholdMinutes: 240,
  halfDaySalaryMode: "HALF_DAY_RATE",
  maxLatesBeforeDeduction: 3,
  lateDeductionPercent: 0.25,
  breakDeductionEnabled: false,
  lunchDeductionEnabled: false,
  breakGraceMinutes: 0,
  lunchGraceMinutes: 0,
  pauseDeductionSalaryBasis: "BASE_SALARY",
  breakDeductionMethod: "HOURLY_RATE",
  lunchDeductionMethod: "HOURLY_RATE",
  breakFixedPerMinute: 0,
  lunchFixedPerMinute: 0,
  maxPauseDeductionPerDay: 0,
  pauseOverdueAlertEnabled: true,
  pauseOverdueRepeatMinutes: 5,
  pauseOverdueMaxReminders: 3,
  pauseOverdueEscalateMinutes: 15,
  pauseAutoEndMinutes: 0,
  allowWfh: true,
  requireOtApproval: false,
  geofenceStrict: false,
  requireTrustedDevice: false,
  deviceVerificationEnabled: true,
  deviceConflictAlertEnabled: true,
  deviceConflictAutoBlock: false,
  allowSharedKioskDevice: false,
  shootRecoveryEnabled: true,
  shootRecoveryThresholdMinutes: 720,
  shootTravelOtEnabled: true,
  shootTravelOtThresholdMinutes: 360,
  shootTravelOtMultiplier: 0.5,
  shootOtMultiplier: 1.5,
  shootOtSalaryBasis: "BASE_SALARY",
  travelAllowanceEnabled: true,
  travelAllowanceMultiplier: 1,
  weeklyOffDays: "0",
};

// Older production branches may not have the optional shoot-policy columns yet.
// Keep the core policy pages readable while the additive migration is deployed.
const LEGACY_POLICY_SELECT = {
  id: true,
  organizationId: true,
  workingDaysPerMonth: true,
  probationMonths: true,
  // New paid-leave fields are omitted here so old branches can still be read
  // until the additive migration has been deployed.
  monthlyPermissionHours: true,
  permissionRequiresProbation: true,
  payrollCycleStartDay: true,
  payrollCycleEndDay: true,
  payrollDayBasis: true,
  halfDayThresholdMinutes: true,
  maxLatesBeforeDeduction: true,
  lateDeductionPercent: true,
  allowWfh: true,
  requireOtApproval: true,
  geofenceStrict: true,
  weeklyOffDays: true,
  createdAt: true,
  updatedAt: true,
};

const normalizePolicy = (policy, organizationId, isDefault = false) => ({
  ...(policy || {}),
  organizationId,
  lateDeductionPercent: Number(policy?.lateDeductionPercent ?? DEFAULT_POLICY.lateDeductionPercent),
  weeklyOffWorkMultiplier: Number(policy?.weeklyOffWorkMultiplier ?? DEFAULT_POLICY.weeklyOffWorkMultiplier),
  weeklyOffWorkCountsAsOvertime: Boolean(policy?.weeklyOffWorkCountsAsOvertime ?? DEFAULT_POLICY.weeklyOffWorkCountsAsOvertime),
  halfDaySalaryMode: ["HALF_DAY_RATE", "PRO_RATA_HOURS"].includes(String(policy?.halfDaySalaryMode)) ? String(policy.halfDaySalaryMode) : DEFAULT_POLICY.halfDaySalaryMode,
  breakDeductionEnabled: Boolean(policy?.breakDeductionEnabled ?? DEFAULT_POLICY.breakDeductionEnabled),
  lunchDeductionEnabled: Boolean(policy?.lunchDeductionEnabled ?? DEFAULT_POLICY.lunchDeductionEnabled),
  pauseDeductionStartDate: policyDateKey(policy?.pauseDeductionStartDate),
  pauseDeductionEndDate: policyDateKey(policy?.pauseDeductionEndDate),
  breakGraceMinutes: Number(policy?.breakGraceMinutes ?? DEFAULT_POLICY.breakGraceMinutes),
  lunchGraceMinutes: Number(policy?.lunchGraceMinutes ?? DEFAULT_POLICY.lunchGraceMinutes),
  pauseDeductionSalaryBasis: String(policy?.pauseDeductionSalaryBasis ?? DEFAULT_POLICY.pauseDeductionSalaryBasis),
  breakDeductionMethod: String(policy?.breakDeductionMethod ?? DEFAULT_POLICY.breakDeductionMethod),
  lunchDeductionMethod: String(policy?.lunchDeductionMethod ?? DEFAULT_POLICY.lunchDeductionMethod),
  breakFixedPerMinute: Number(policy?.breakFixedPerMinute ?? DEFAULT_POLICY.breakFixedPerMinute),
  lunchFixedPerMinute: Number(policy?.lunchFixedPerMinute ?? DEFAULT_POLICY.lunchFixedPerMinute),
  maxPauseDeductionPerDay: Number(policy?.maxPauseDeductionPerDay ?? DEFAULT_POLICY.maxPauseDeductionPerDay),
  pauseOverdueAlertEnabled: Boolean(policy?.pauseOverdueAlertEnabled ?? DEFAULT_POLICY.pauseOverdueAlertEnabled),
  pauseOverdueRepeatMinutes: Number(policy?.pauseOverdueRepeatMinutes ?? DEFAULT_POLICY.pauseOverdueRepeatMinutes),
  pauseOverdueMaxReminders: Number(policy?.pauseOverdueMaxReminders ?? DEFAULT_POLICY.pauseOverdueMaxReminders),
  pauseOverdueEscalateMinutes: Number(policy?.pauseOverdueEscalateMinutes ?? DEFAULT_POLICY.pauseOverdueEscalateMinutes),
  pauseAutoEndMinutes: Number(policy?.pauseAutoEndMinutes ?? DEFAULT_POLICY.pauseAutoEndMinutes),
  monthlyPaidLeaveDays: Number(policy?.monthlyPaidLeaveDays ?? DEFAULT_POLICY.monthlyPaidLeaveDays),
  paidLeaveCarryForward: Boolean(policy?.paidLeaveCarryForward ?? DEFAULT_POLICY.paidLeaveCarryForward),
  otCashPayoutEnabled: Boolean(policy?.otCashPayoutEnabled ?? DEFAULT_POLICY.otCashPayoutEnabled),
  monthlyPermissionHours: Number(policy?.monthlyPermissionHours ?? DEFAULT_POLICY.monthlyPermissionHours),
  // Older databases do not have the independent paid-leave toggle yet.
  leaveEligibilityActive: Boolean(policy?.leaveEligibilityActive ?? policy?.permissionRequiresProbation ?? DEFAULT_POLICY.leaveEligibilityActive),
  shootRecoveryEnabled: Boolean(policy?.shootRecoveryEnabled ?? DEFAULT_POLICY.shootRecoveryEnabled),
  shootRecoveryThresholdMinutes: Number(policy?.shootRecoveryThresholdMinutes ?? DEFAULT_POLICY.shootRecoveryThresholdMinutes),
  shootTravelOtEnabled: Boolean(policy?.shootTravelOtEnabled ?? DEFAULT_POLICY.shootTravelOtEnabled),
  shootTravelOtThresholdMinutes: Number(policy?.shootTravelOtThresholdMinutes ?? DEFAULT_POLICY.shootTravelOtThresholdMinutes),
  shootTravelOtMultiplier: Number(policy?.shootTravelOtMultiplier ?? DEFAULT_POLICY.shootTravelOtMultiplier),
  shootOtMultiplier: Number(policy?.shootOtMultiplier ?? DEFAULT_POLICY.shootOtMultiplier),
  shootOtSalaryBasis: String(policy?.shootOtSalaryBasis ?? DEFAULT_POLICY.shootOtSalaryBasis),
  travelAllowanceEnabled: Boolean(policy?.travelAllowanceEnabled ?? DEFAULT_POLICY.travelAllowanceEnabled),
  travelAllowanceMultiplier: Number(policy?.travelAllowanceMultiplier ?? DEFAULT_POLICY.travelAllowanceMultiplier),
  isDefault,
});

const parseBoolean = (value) => {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return value.trim().toLowerCase() === "true" || value.trim() === "1";
  return value === 1;
};

class PolicyService {
  /**
   * Get the org attendance policy (returns defaults if not configured)
   */
  async getPolicy(organizationId) {
    let policy;
    try {
      policy = await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: policySelect });
    } catch (error) {
      if (error?.code !== "P2022") throw error;
      try {
        policy = await prisma.attendancePolicy.findUnique({ where: { organizationId }, select: LEGACY_POLICY_SELECT });
        return policy ? normalizePolicy(policy, organizationId) : normalizePolicy(DEFAULT_POLICY, organizationId, true);
      } catch (legacyError) {
        if (legacyError?.code !== "P2022") throw legacyError;
        return normalizePolicy(DEFAULT_POLICY, organizationId, true);
      }
    }

    if (!policy) {
      return normalizePolicy(DEFAULT_POLICY, organizationId, true);
    }

    return normalizePolicy(policy, organizationId);
  }


  /**
   * Upsert org attendance policy
   */
  async upsertPolicy(organizationId, data) {
    const {
      workingDaysPerMonth,
      probationMonths,
      monthlyPaidLeaveDays,
      paidLeaveCarryForward,
      otCashPayoutEnabled,
      monthlyPermissionHours,
      permissionRequiresProbation,
      leaveEligibilityActive,
      payrollCycleStartDay,
      payrollCycleEndDay,
      payrollDayBasis,
      weeklyOffWorkMultiplier,
      weeklyOffWorkCountsAsOvertime,
      halfDayThresholdMinutes,
      halfDaySalaryMode,
      maxLatesBeforeDeduction,
      lateDeductionPercent,
      breakDeductionEnabled,
      lunchDeductionEnabled,
      pauseDeductionStartDate,
      pauseDeductionEndDate,
      breakGraceMinutes,
      lunchGraceMinutes,
      pauseDeductionSalaryBasis,
      breakDeductionMethod,
      lunchDeductionMethod,
      breakFixedPerMinute,
      lunchFixedPerMinute,
      maxPauseDeductionPerDay,
      pauseOverdueAlertEnabled,
      pauseOverdueRepeatMinutes,
      pauseOverdueMaxReminders,
      pauseOverdueEscalateMinutes,
      pauseAutoEndMinutes,
      allowWfh,
      requireOtApproval,
      geofenceStrict,
      requireTrustedDevice,
      deviceVerificationEnabled,
      deviceConflictAlertEnabled,
      deviceConflictAutoBlock,
      allowSharedKioskDevice,
      shootRecoveryEnabled,
      shootRecoveryThresholdMinutes,
      shootTravelOtEnabled,
      shootTravelOtThresholdMinutes,
      shootTravelOtMultiplier,
      shootOtMultiplier,
      shootOtSalaryBasis,
      travelAllowanceEnabled,
      travelAllowanceMultiplier,
      weeklyOffDays,
    } = data;

    const payload = {};
    if (workingDaysPerMonth !== undefined) payload.workingDaysPerMonth = boundedNumber("Working days per month", workingDaysPerMonth, { min: 1, max: 31, integer: true });
    if (probationMonths !== undefined) payload.probationMonths = boundedNumber("Probation months", probationMonths, { min: 0, max: 36, integer: true });
    if (monthlyPaidLeaveDays !== undefined) payload.monthlyPaidLeaveDays = boundedNumber("Monthly paid leave days", monthlyPaidLeaveDays, { min: 0, max: 31 });
    if (paidLeaveCarryForward !== undefined) payload.paidLeaveCarryForward = parseBoolean(paidLeaveCarryForward);
    if (otCashPayoutEnabled !== undefined) payload.otCashPayoutEnabled = parseBoolean(otCashPayoutEnabled);
    if (monthlyPermissionHours !== undefined) payload.monthlyPermissionHours = boundedNumber("Monthly permission hours", monthlyPermissionHours, { min: 0, max: 100 });
    if (permissionRequiresProbation !== undefined) payload.permissionRequiresProbation = parseBoolean(permissionRequiresProbation);
    if (leaveEligibilityActive !== undefined) payload.leaveEligibilityActive = parseBoolean(leaveEligibilityActive);
    if (payrollCycleStartDay !== undefined) payload.payrollCycleStartDay = normalizeCycleDay(payrollCycleStartDay, DEFAULT_POLICY.payrollCycleStartDay);
    if (payrollCycleEndDay !== undefined) payload.payrollCycleEndDay = normalizeCycleDay(payrollCycleEndDay, DEFAULT_POLICY.payrollCycleEndDay);
    if (payrollDayBasis !== undefined) payload.payrollDayBasis = normalizeDayBasis(payrollDayBasis, DEFAULT_POLICY.payrollDayBasis);
    if (weeklyOffWorkMultiplier !== undefined) {
      const multiplier = Number(weeklyOffWorkMultiplier);
      if (![1, 2].includes(multiplier)) {
        const error = new Error("Weekly-off work multiplier must be either 1 or 2.");
        error.statusCode = 400;
        throw error;
      }
      payload.weeklyOffWorkMultiplier = multiplier;
    }
    if (weeklyOffWorkCountsAsOvertime !== undefined) payload.weeklyOffWorkCountsAsOvertime = parseBoolean(weeklyOffWorkCountsAsOvertime);
    if (halfDayThresholdMinutes !== undefined) payload.halfDayThresholdMinutes = boundedNumber("Half-day threshold", halfDayThresholdMinutes, { min: 0, max: 1440, integer: true });
    if (halfDaySalaryMode !== undefined) payload.halfDaySalaryMode = ["HALF_DAY_RATE", "PRO_RATA_HOURS"].includes(String(halfDaySalaryMode)) ? String(halfDaySalaryMode) : DEFAULT_POLICY.halfDaySalaryMode;
    if (maxLatesBeforeDeduction !== undefined) payload.maxLatesBeforeDeduction = boundedNumber("Lates before deduction", maxLatesBeforeDeduction, { min: 0, max: 31, integer: true });
    if (lateDeductionPercent !== undefined) payload.lateDeductionPercent = boundedNumber("Late deduction (fraction of daily rate)", lateDeductionPercent, { min: 0, max: 1 });
    if (breakDeductionEnabled !== undefined) payload.breakDeductionEnabled = parseBoolean(breakDeductionEnabled);
    if (lunchDeductionEnabled !== undefined) payload.lunchDeductionEnabled = parseBoolean(lunchDeductionEnabled);
    if (pauseDeductionStartDate !== undefined) payload.pauseDeductionStartDate = parsePolicyDate("Deduction start date", pauseDeductionStartDate);
    if (pauseDeductionEndDate !== undefined) payload.pauseDeductionEndDate = parsePolicyDate("Deduction end date", pauseDeductionEndDate);
    if (breakGraceMinutes !== undefined) payload.breakGraceMinutes = boundedNumber("Break grace minutes", breakGraceMinutes, { min: 0, max: 1440, integer: true });
    if (lunchGraceMinutes !== undefined) payload.lunchGraceMinutes = boundedNumber("Lunch grace minutes", lunchGraceMinutes, { min: 0, max: 1440, integer: true });
    if (pauseDeductionSalaryBasis !== undefined) payload.pauseDeductionSalaryBasis = ["BASE_SALARY", "GROSS_SALARY", "MONTHLY_CTC"].includes(String(pauseDeductionSalaryBasis)) ? String(pauseDeductionSalaryBasis) : DEFAULT_POLICY.pauseDeductionSalaryBasis;
    if (breakDeductionMethod !== undefined) payload.breakDeductionMethod = ["HOURLY_RATE", "FIXED_PER_MINUTE", "HALF_DAY_SALARY"].includes(String(breakDeductionMethod)) ? String(breakDeductionMethod) : DEFAULT_POLICY.breakDeductionMethod;
    if (lunchDeductionMethod !== undefined) payload.lunchDeductionMethod = ["HOURLY_RATE", "FIXED_PER_MINUTE", "HALF_DAY_SALARY"].includes(String(lunchDeductionMethod)) ? String(lunchDeductionMethod) : DEFAULT_POLICY.lunchDeductionMethod;
    if (breakFixedPerMinute !== undefined) payload.breakFixedPerMinute = boundedNumber("Fixed break deduction per minute", breakFixedPerMinute, { min: 0, max: 100000 });
    if (lunchFixedPerMinute !== undefined) payload.lunchFixedPerMinute = boundedNumber("Fixed lunch deduction per minute", lunchFixedPerMinute, { min: 0, max: 100000 });
    if (maxPauseDeductionPerDay !== undefined) payload.maxPauseDeductionPerDay = boundedNumber("Maximum pause deduction per day", maxPauseDeductionPerDay, { min: 0, max: 100000 });
    if (pauseOverdueAlertEnabled !== undefined) payload.pauseOverdueAlertEnabled = parseBoolean(pauseOverdueAlertEnabled);
    if (pauseOverdueRepeatMinutes !== undefined) payload.pauseOverdueRepeatMinutes = boundedNumber("Overdue reminder interval", pauseOverdueRepeatMinutes, { min: 1, max: 120, integer: true });
    if (pauseOverdueMaxReminders !== undefined) payload.pauseOverdueMaxReminders = boundedNumber("Maximum overdue reminders", pauseOverdueMaxReminders, { min: 0, max: 12, integer: true });
    if (pauseOverdueEscalateMinutes !== undefined) payload.pauseOverdueEscalateMinutes = boundedNumber("HR alert delay", pauseOverdueEscalateMinutes, { min: 0, max: 480, integer: true });
    if (pauseAutoEndMinutes !== undefined) payload.pauseAutoEndMinutes = boundedNumber("Auto end delay", pauseAutoEndMinutes, { min: 0, max: 480, integer: true });
    if (allowWfh !== undefined) payload.allowWfh = parseBoolean(allowWfh);
    if (requireOtApproval !== undefined) payload.requireOtApproval = parseBoolean(requireOtApproval);
    if (geofenceStrict !== undefined) payload.geofenceStrict = parseBoolean(geofenceStrict);
    if (requireTrustedDevice !== undefined) payload.requireTrustedDevice = parseBoolean(requireTrustedDevice);
    if (deviceVerificationEnabled !== undefined) payload.deviceVerificationEnabled = parseBoolean(deviceVerificationEnabled);
    if (deviceConflictAlertEnabled !== undefined) payload.deviceConflictAlertEnabled = parseBoolean(deviceConflictAlertEnabled);
    if (deviceConflictAutoBlock !== undefined) payload.deviceConflictAutoBlock = parseBoolean(deviceConflictAutoBlock);
    if (allowSharedKioskDevice !== undefined) payload.allowSharedKioskDevice = parseBoolean(allowSharedKioskDevice);
    if (shootRecoveryEnabled !== undefined) payload.shootRecoveryEnabled = parseBoolean(shootRecoveryEnabled);
    if (shootRecoveryThresholdMinutes !== undefined) payload.shootRecoveryThresholdMinutes = boundedNumber("Shoot recovery threshold", shootRecoveryThresholdMinutes, { min: 1, max: 2880, integer: true });
    if (shootTravelOtEnabled !== undefined) payload.shootTravelOtEnabled = parseBoolean(shootTravelOtEnabled);
    if (shootTravelOtThresholdMinutes !== undefined) payload.shootTravelOtThresholdMinutes = boundedNumber("Travel OT threshold", shootTravelOtThresholdMinutes, { min: 1, max: 2880, integer: true });
    if (shootTravelOtMultiplier !== undefined) payload.shootTravelOtMultiplier = boundedNumber("Travel overtime multiplier", shootTravelOtMultiplier, { min: 0, max: 5 });
    if (shootOtMultiplier !== undefined) payload.shootOtMultiplier = boundedNumber("Shoot overtime multiplier", shootOtMultiplier, { min: 0, max: 5 });
    if (shootOtSalaryBasis !== undefined) payload.shootOtSalaryBasis = ["BASE_SALARY", "MONTHLY_CTC"].includes(String(shootOtSalaryBasis)) ? String(shootOtSalaryBasis) : DEFAULT_POLICY.shootOtSalaryBasis;
    if (travelAllowanceEnabled !== undefined) payload.travelAllowanceEnabled = parseBoolean(travelAllowanceEnabled);
    if (travelAllowanceMultiplier !== undefined) payload.travelAllowanceMultiplier = boundedNumber("Travel allowance multiplier", travelAllowanceMultiplier, { min: 0, max: 10 });
    if (weeklyOffDays !== undefined) payload.weeklyOffDays = normalizeWeeklyOffDays(weeklyOffDays);

    if (pauseDeductionStartDate !== undefined || pauseDeductionEndDate !== undefined) {
      const currentDates = await prisma.attendancePolicy.findUnique({
        where: { organizationId },
        select: { pauseDeductionStartDate: true, pauseDeductionEndDate: true },
      });
      const start = Object.hasOwn(payload, "pauseDeductionStartDate") ? payload.pauseDeductionStartDate : currentDates?.pauseDeductionStartDate;
      const end = Object.hasOwn(payload, "pauseDeductionEndDate") ? payload.pauseDeductionEndDate : currentDates?.pauseDeductionEndDate;
      if (start && end && policyDateKey(start) > policyDateKey(end)) {
        const error = new Error("Deduction end date must be on or after the start date.");
        error.statusCode = 400;
        throw error;
      }
    }

    // Pause deductions are a payroll entitlement. Existing plan records expose
    // the single source of truth for whether payroll is active in this tenant.
    if ((payload.breakDeductionEnabled || payload.lunchDeductionEnabled)) {
      const organization = await prisma.organization.findUnique({
        where: { id: organizationId },
        select: { subscription: { select: { hasPayroll: true } } },
      });
      if (organization?.subscription && organization.subscription.hasPayroll === false) {
        const error = new Error("Extra break/lunch salary deductions require a Payroll-enabled plan.");
        error.statusCode = 402;
        throw error;
      }
    }
    const createPayload = { ...DEFAULT_POLICY, ...payload };

    const save = () =>
      prisma.attendancePolicy.upsert({
        where: { organizationId },
        update: payload,
        create: { organizationId, ...createPayload },
      });

    let policy;
    let shiftsUpdated = 0;
    if (payload.weeklyOffDays !== undefined) {
      // Every shift in the company follows the company weekly off, so attendance, leave, payroll and the
      // absent marker (which all read the shift's working days) agree with the policy straight away.
      const workingDays = workingDaysFromWeeklyOff(payload.weeklyOffDays);
      const [saved, updated] = await prisma.$transaction([
        save(),
        prisma.shift.updateMany({ where: { organizationId }, data: { workingDays } }),
      ]);
      policy = saved;
      shiftsUpdated = updated.count;
    } else {
      try {
        policy = await save();
      } catch (error) {
        if (error?.code !== "P2022") throw error;
        const legacyPayload = { ...payload };
        delete legacyPayload.leaveEligibilityActive;
        delete legacyPayload.shootRecoveryEnabled;
        delete legacyPayload.shootRecoveryThresholdMinutes;
        delete legacyPayload.shootTravelOtEnabled;
        delete legacyPayload.shootTravelOtThresholdMinutes;
        delete legacyPayload.shootTravelOtMultiplier;
        delete legacyPayload.shootOtMultiplier;
        delete legacyPayload.shootOtSalaryBasis;
        delete legacyPayload.travelAllowanceEnabled;
        delete legacyPayload.travelAllowanceMultiplier;
        delete legacyPayload.breakDeductionEnabled;
        delete legacyPayload.lunchDeductionEnabled;
        delete legacyPayload.pauseDeductionStartDate;
        delete legacyPayload.pauseDeductionEndDate;
        delete legacyPayload.breakGraceMinutes;
        delete legacyPayload.lunchGraceMinutes;
        delete legacyPayload.pauseDeductionSalaryBasis;
        delete legacyPayload.breakDeductionMethod;
        delete legacyPayload.lunchDeductionMethod;
        delete legacyPayload.breakFixedPerMinute;
        delete legacyPayload.lunchFixedPerMinute;
        delete legacyPayload.maxPauseDeductionPerDay;
        delete legacyPayload.halfDaySalaryMode;
        delete legacyPayload.weeklyOffWorkMultiplier;
        delete legacyPayload.weeklyOffWorkCountsAsOvertime;
        delete legacyPayload.pauseOverdueAlertEnabled;
        delete legacyPayload.pauseOverdueRepeatMinutes;
        delete legacyPayload.pauseOverdueMaxReminders;
        delete legacyPayload.pauseOverdueEscalateMinutes;
        delete legacyPayload.pauseAutoEndMinutes;
        policy = await prisma.attendancePolicy.upsert({
          where: { organizationId },
          update: legacyPayload,
          create: { organizationId, ...legacyPayload },
          select: LEGACY_POLICY_SELECT,
        });
        return normalizePolicy(policy, organizationId);
      }
    }

    return { ...normalizePolicy(policy, organizationId), ...(payload.weeklyOffDays !== undefined ? { shiftsUpdated } : {}) };
  }
  async listLateComingRules(organizationId) {
    const rules = await prisma.lateComingLopRule.findMany({ where: { organizationId }, orderBy: [{ lateDays: "asc" }, { createdAt: "asc" }] });
    return rules.map((rule) => ({ ...rule, lopDays: Number(rule.lopDays) }));
  }

  async createLateComingRule(organizationId, data) {
    const lateDays = Number(data.lateDays);
    const lopDays = Number(data.lopDays);
    const graceMinutes = Number(data.graceMinutes ?? 0);
    if (!Number.isInteger(lateDays) || lateDays < 1) throw new Error("Late days must be a positive whole number");
    if (!Number.isFinite(lopDays) || lopDays <= 0 || lopDays > 31) throw new Error("LOP days must be greater than 0 and no more than 31");
    if (!Number.isInteger(graceMinutes) || graceMinutes < 0 || graceMinutes > 1440) throw new Error("Grace time must be between 0 and 1440 minutes");
    const rule = await prisma.lateComingLopRule.create({ data: { organizationId, lateDays, lopDays, graceMinutes, isActive: data.isActive !== false, remarks: String(data.remarks || "").trim() || null } });
    return { ...rule, lopDays: Number(rule.lopDays) };
  }

  async updateLateComingRule(organizationId, id, data) {
    const existing = await prisma.lateComingLopRule.findFirst({ where: { id, organizationId } });
    if (!existing) throw new Error("Late-coming LOP rule not found");
    const payload = {};
    if (data.lateDays !== undefined) payload.lateDays = Number(data.lateDays);
    if (data.lopDays !== undefined) payload.lopDays = Number(data.lopDays);
    if (data.graceMinutes !== undefined) payload.graceMinutes = Number(data.graceMinutes);
    if (data.isActive !== undefined) payload.isActive = parseBoolean(data.isActive);
    if (data.remarks !== undefined) payload.remarks = String(data.remarks || "").trim() || null;
    if (payload.lateDays !== undefined && (!Number.isInteger(payload.lateDays) || payload.lateDays < 1)) throw new Error("Late days must be a positive whole number");
    if (payload.lopDays !== undefined && (!Number.isFinite(payload.lopDays) || payload.lopDays <= 0 || payload.lopDays > 31)) throw new Error("LOP days must be greater than 0 and no more than 31");
    if (payload.graceMinutes !== undefined && (!Number.isInteger(payload.graceMinutes) || payload.graceMinutes < 0 || payload.graceMinutes > 1440)) throw new Error("Grace time must be between 0 and 1440 minutes");
    const rule = await prisma.lateComingLopRule.update({ where: { id }, data: payload });
    return { ...rule, lopDays: Number(rule.lopDays) };
  }

  async deleteLateComingRule(organizationId, id) {
    const result = await prisma.lateComingLopRule.deleteMany({ where: { id, organizationId } });
    if (!result.count) throw new Error("Late-coming LOP rule not found");
  }

  // ── Short-hours pay policies (tiered pay for days below the shift target, by date range) ──
  _presentShortHours(row) {
    return {
      id: row.id,
      name: row.name,
      effectiveFrom: policyDateKey(row.effectiveFrom),
      effectiveTo: policyDateKey(row.effectiveTo),
      tiers: normalizeTiers(row.tiers),
      isActive: row.isActive,
      remarks: row.remarks,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async listShortHoursPolicies(organizationId) {
    const rows = await prisma.shortHoursPolicy.findMany({ where: { organizationId }, orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }] });
    return rows.map((row) => this._presentShortHours(row));
  }

  async _assertNoOverlap(organizationId, { id, effectiveFrom, effectiveTo, isActive }) {
    if (!isActive) return;
    const others = await prisma.shortHoursPolicy.findMany({ where: { organizationId, isActive: true, ...(id ? { NOT: { id } } : {}) } });
    const clash = others.find((other) => rangesOverlap(effectiveFrom, effectiveTo, policyDateKey(other.effectiveFrom), policyDateKey(other.effectiveTo)));
    if (clash) {
      const error = new Error(`These dates overlap the active policy "${clash.name}" (${policyDateKey(clash.effectiveFrom)} to ${policyDateKey(clash.effectiveTo) || "no end date"}). End that policy first or choose different dates.`);
      error.statusCode = 409;
      throw error;
    }
  }

  async saveShortHoursPolicy(organizationId, actorUserId, data, id = null) {
    const existing = id ? await prisma.shortHoursPolicy.findFirst({ where: { id, organizationId } }) : null;
    if (id && !existing) {
      const error = new Error("Short-hours policy not found");
      error.statusCode = 404;
      throw error;
    }
    const name = String(data.name ?? existing?.name ?? "").trim();
    if (!name || name.length > 80) {
      const error = new Error("Give the policy a name (up to 80 characters).");
      error.statusCode = 400;
      throw error;
    }
    const effectiveFromDate = data.effectiveFrom !== undefined ? parsePolicyDate("Start date", data.effectiveFrom) : existing?.effectiveFrom;
    const effectiveToDate = data.effectiveTo !== undefined ? parsePolicyDate("End date", data.effectiveTo) : existing?.effectiveTo ?? null;
    if (!effectiveFromDate) {
      const error = new Error("Choose the date this policy starts from.");
      error.statusCode = 400;
      throw error;
    }
    const effectiveFrom = policyDateKey(effectiveFromDate);
    const effectiveTo = policyDateKey(effectiveToDate);
    if (effectiveTo && effectiveTo < effectiveFrom) {
      const error = new Error("The end date cannot be before the start date.");
      error.statusCode = 400;
      throw error;
    }
    const tiers = normalizeTiers(data.tiers ?? existing?.tiers);
    const isActive = data.isActive === undefined ? existing?.isActive ?? true : parseBoolean(data.isActive);
    await this._assertNoOverlap(organizationId, { id, effectiveFrom, effectiveTo, isActive });
    const payload = { name, effectiveFrom: effectiveFromDate, effectiveTo: effectiveToDate, tiers, isActive, remarks: data.remarks === undefined ? existing?.remarks ?? null : String(data.remarks || "").trim() || null };
    const row = id
      ? await prisma.shortHoursPolicy.update({ where: { id }, data: payload })
      : await prisma.shortHoursPolicy.create({ data: { ...payload, organizationId, createdById: actorUserId || null } });
    return this._presentShortHours(row);
  }

  async deleteShortHoursPolicy(organizationId, id) {
    const result = await prisma.shortHoursPolicy.deleteMany({ where: { id, organizationId } });
    if (!result.count) {
      const error = new Error("Short-hours policy not found");
      error.statusCode = 404;
      throw error;
    }
  }
}

module.exports = new PolicyService();

const prisma = require("../config/database");
const policyService = require("./policy.service");
const auditService = require("./audit.service");
const notificationService = require("./notification.service");
const notificationDelivery = require("./notification-delivery.service");
const travelAllowanceService = require("./travel-allowance.service");

const REVIEWERS = ["SUPER_ADMIN", "COMPANY_ADMIN", "FINANCE_PAYROLL_ADMIN", "DEPARTMENT_MANAGER", "TEAM_LEADER", "MANAGER", "HR"];
const fail = (message, statusCode = 400) => { const error = new Error(message); error.statusCode = statusCode; return error; };
const clean = (value, max = 500) => String(value || "").trim().slice(0, max);
const number = (value, fallback = 0) => { const result = Number(value); return Number.isFinite(result) ? result : fallback; };
const boolean = (value) => value === true || value === 1 || String(value).toLowerCase() === "true" || String(value) === "1";
const dateOnly = (value) => { const date = new Date(`${String(value || "").slice(0, 10)}T00:00:00.000Z`); return Number.isNaN(date.getTime()) ? null : date; };
const minutesBetween = (start, end) => {
  if (!start || !end) return 0;
  const a = new Date(start), b = new Date(end);
  return Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) ? 0 : Math.max(0, Math.round((b.getTime() - a.getTime()) / 60000));
};
const clockMinutes = (value) => {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})/);
  if (!match) return 0;
  return Number(match[1]) * 60 + Number(match[2]);
};
const companyWorkingMinutes = (shift) => {
  if (Number(shift?.totalWorkingMinutes) > 0) return Number(shift.totalWorkingMinutes);
  const start = clockMinutes(shift?.startTime);
  const end = clockMinutes(shift?.endTime);
  if (!start && !end) return 8 * 60;
  let minutes = end - start;
  if (minutes <= 0) minutes += 24 * 60;
  if (shift?.breakIncluded) minutes -= Number(shift.breakMinutes || 0);
  if (shift?.lunchIncluded) minutes -= Number(shift.lunchMinutes || 0);
  return Math.max(0, minutes);
};
const sumItems = (items) => Array.isArray(items) ? items.reduce((sum, item) => sum + Math.max(0, number(item?.amount)), 0) : 0;
const hmLabel = (minutes) => `${Math.floor(Math.max(0, minutes) / 60)}h ${Math.max(0, minutes) % 60}m`;
const travelOtAmountFor = (salary, policy, minutes) => {
  let salaryBase = policy.shootOtSalaryBasis === "MONTHLY_CTC" ? number(salary?.monthlyCtc) : number(salary?.baseSalary);
  // Some employee records only have CTC populated. Keep the auto amount useful
  // instead of displaying ₹0 when another valid salary basis is available.
  if (salaryBase <= 0) salaryBase = number(salary?.monthlyCtc) || number(salary?.annualCtc) / 12;
  const hourlyRate = salaryBase > 0 ? salaryBase / Number(policy.workingDaysPerMonth || 26) / 8 : 0;
  return Math.round((hourlyRate * Math.max(0, Number(minutes) || 0) / 60 * number(policy.shootTravelOtMultiplier, 0.5)) * 100) / 100;
};
const assertNotOwn = (row, reviewerUserId) => { if (row.employee?.userId === reviewerUserId) throw fail("You cannot review your own shoot settlement.", 403); };
const audit = (organizationId, userId, action, row, eventType, details) => auditService.logAction({ organizationId, userId, action, entity: "SHOOT_SETTLEMENT", entityId: row.id, employeeId: row.employeeId, eventType, details });
// A failed notification must never undo a settlement that was already saved.
const notifyEmployee = async (organizationId, userId, title, message) => {
  if (!userId) return;
  try { await notificationDelivery.createMany({ data: [{ organizationId, userId, title, message, type: "ATTENDANCE" }] }); } catch (error) { console.warn("[ShootSettlement] notification failed:", error.message); }
};
const normalizeItems = (items, label) => {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 50).map((item) => ({ category: clean(item?.category || label, 60), amount: Math.round(Math.max(0, number(item?.amount)) * 100) / 100, note: clean(item?.note, 300) })).filter((item) => item.amount > 0);
};

class ShootSettlementService {
  async create(userId, organizationId, body = {}) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId, deletedAt: null }, select: { id: true, shift: { select: { startTime: true, endTime: true, totalWorkingMinutes: true, breakMinutes: true, lunchMinutes: true, breakIncluded: true, lunchIncluded: true } } } });
    if (!employee) throw fail("Your employee profile could not be found.", 404);
    const shootDate = dateOnly(body.shootDate);
    if (!shootDate) throw fail("Choose the shoot date.");
    const shootRequest = await prisma.shootRequest.findFirst({ where: { id: String(body.shootRequestId || ""), organizationId, status: "APPROVED", participants: { some: { employeeId: employee.id } } }, select: { id: true, date: true, location: true } });
    if (!shootRequest) throw fail("Only an approved shoot can have a settlement.", 422);
    if (shootDate.getTime() !== new Date(shootRequest.date).getTime()) throw fail("Settlement date must match the approved shoot date.", 422);
    const existing = await prisma.shootSettlement.findUnique({ where: { employeeId_shootRequestId: { employeeId: employee.id, shootRequestId: shootRequest.id } }, select: { id: true, status: true } });
    if (existing && existing.status !== "REJECTED") throw fail("This shoot settlement was already submitted.", 409);

    const travelStart = body.travelStart ? new Date(body.travelStart) : null;
    const travelEnd = body.travelEnd ? new Date(body.travelEnd) : null;
    const travelBranchId = String(body.travelBranchId || "").trim() || null;
    let travelCalculation = null;
    if (travelBranchId) {
      travelCalculation = await travelAllowanceService.calculateForEmployee(organizationId, employee.id, travelBranchId, shootDate);
      const existingTravelRequest = await prisma.travelAllowanceRequest.findFirst({
        where: { organizationId, employeeId: employee.id, branchId: travelBranchId, travelDate: shootDate, status: { not: "REJECTED" } },
        select: { id: true },
      });
      if (existingTravelRequest) throw fail("This trip already has a separate travel allowance request.", 409);
    }
    const enteredTravelMinutes = travelCalculation
      ? Math.round(travelCalculation.travelHours * 60)
      : body.travelMinutes !== undefined && body.travelMinutes !== null ? Math.round(number(body.travelMinutes)) : null;
    if (enteredTravelMinutes !== null && enteredTravelMinutes < 0) throw fail("Travel hours cannot be negative.");
    if (enteredTravelMinutes === null && (!travelStart || !travelEnd || Number.isNaN(travelStart.getTime()) || Number.isNaN(travelEnd.getTime()) || travelEnd <= travelStart)) throw fail("Enter total travel hours.");
    const travelMinutes = enteredTravelMinutes ?? minutesBetween(travelStart, travelEnd);
    const shootStart = body.shootStart ? new Date(body.shootStart) : null;
    const shootEnd = body.shootEnd ? new Date(body.shootEnd) : null;
    if ((shootStart && Number.isNaN(shootStart.getTime())) || (shootEnd && Number.isNaN(shootEnd.getTime())) || (shootStart && shootEnd && shootEnd <= shootStart)) throw fail("Enter a valid shoot start and end time.");
    const returnedNextDay = boolean(body.returnedNextDay);
    const shootMinutesInput = Math.max(0, Math.round(number(body.shootMinutes)));
    const shootMinutesFromRange = shootStart && shootEnd ? minutesBetween(shootStart, shootEnd) : 0;
    const returnedAttendance = await prisma.attendance.findFirst({ where: { employeeId: employee.id, organizationId, date: shootDate }, select: { id: true, checkIn: true, checkOut: true, overtimeMinutes: true, workingMinutes: true } });
    if (!returnedAttendance?.checkIn || !returnedAttendance?.checkOut) throw fail("Complete your Shoot Out before submitting this settlement.", 422);
    const shootMinutes = shootMinutesFromRange || shootMinutesInput || Math.max(0, Number(returnedAttendance.workingMinutes || 0));
    if (!shootMinutes) throw fail("Add the total shoot working time.");
    const policy = await policyService.getPolicy(organizationId);
    const totalDutyMinutes = shootMinutes + travelMinutes;
    const recoveryLeaveEligible = Boolean(policy.shootRecoveryEnabled && returnedNextDay && totalDutyMinutes >= Number(policy.shootRecoveryThresholdMinutes || 720));
    const companyMinutes = companyWorkingMinutes(employee.shift);
    const shootOvertimeMinutes = returnedNextDay ? Math.max(0, shootMinutes - companyMinutes) : 0;
    // Configured travel time determines the separate location allowance; it is never overtime.
    const travelOvertimeMinutes = 0;
    const allowanceItems = normalizeItems(body.allowances, "Allowance").filter((item) => item.category.toLowerCase() !== "location-based travel allowance");
    if (travelCalculation?.allowanceAmount > 0) allowanceItems.push({ category: "Location-based Travel Allowance", amount: travelCalculation.allowanceAmount, note: `${travelCalculation.branch.name} · ${travelCalculation.travelHours} configured travel hours` });
    const data = {
      organizationId, employeeId: employee.id, shootRequestId: shootRequest.id, attendanceId: returnedAttendance.id || null, shootDate, shootStart, shootEnd,
      travelStart, travelEnd,
      travelBranchId: travelCalculation?.branch.id || null,
      travelLocationName: travelCalculation?.branch.name || (travelMinutes > 0 ? shootRequest.location : null),
      travelHoursSnapshot: travelCalculation?.travelHours ?? (travelMinutes > 0 ? Math.round((travelMinutes / 60) * 100) / 100 : null),
      travelAllowanceAmount: travelCalculation?.allowanceAmount ?? null,
      returnedNextDay, shootMinutes, travelMinutes, shootOvertimeMinutes,
      travelOvertimeMinutes,
      totalDutyMinutes, recoveryLeaveEligible, recoveryLeaveRequested: Boolean(body.recoveryLeaveRequested && recoveryLeaveEligible),
      recoveryLeaveStatus: null, recoveryLeaveDate: body.recoveryLeaveDate ? dateOnly(body.recoveryLeaveDate) : null,
      allowances: allowanceItems, expenses: normalizeItems(body.expenses, "Expense"), employeeNote: clean(body.employeeNote, 1000) || null,
      // Configured travel allowance is stored with the settlement for payroll after approval.
      overtimeStatus: shootOvertimeMinutes > 0 ? "PENDING" : "APPROVED",
      overtimeReviewNote: null, overtimeReviewedBy: null, overtimeReviewedAt: null,
      shootOvertimeStatus: shootOvertimeMinutes > 0 ? "PENDING" : "APPROVED",
      shootOvertimeReviewNote: null, shootOvertimeReviewedBy: null, shootOvertimeReviewedAt: null,
      travelOvertimeStatus: "APPROVED",
      travelOvertimeReviewNote: null, travelOvertimeReviewedBy: null, travelOvertimeReviewedAt: null,
      status: "PENDING", payrollStatus: "NOT_READY", reviewedBy: null, reviewedAt: null, hrNote: null,
    };
    if (data.recoveryLeaveRequested && !data.recoveryLeaveDate) throw fail("Choose the recovery leave date.");
    const saved = existing
      ? await prisma.shootSettlement.update({ where: { id: existing.id }, data })
      : await prisma.shootSettlement.create({ data });
    await audit(organizationId, userId, "CREATE", saved, "SHOOT_SETTLEMENT_SUBMITTED", { shootMinutes, travelMinutes, travelBranchId: data.travelBranchId, travelAllowanceAmount: data.travelAllowanceAmount });
    await notificationService.notifyReviewersOfRequest({ organizationId, employeeId: employee.id, title: "Shoot settlement approval required", summary: "submitted a shoot settlement. Open Approvals to review it.", type: "APPROVAL" });
    return saved;
  }

  async mine(userId, organizationId) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId }, select: { id: true } });
    if (!employee) return [];
    try {
      return await prisma.shootSettlement.findMany({ where: { organizationId, employeeId: employee.id }, include: { shootRequest: { select: { shootName: true, location: true, date: true } } }, orderBy: { createdAt: "desc" }, take: 100 });
    } catch (error) {
      if (error?.code === "P2021" || error?.code === "P2022") return [];
      throw error;
    }
  }

  async list(organizationId, role, query = {}) {
    if (!REVIEWERS.includes(role)) throw fail("Only HR or an approved reviewer can view shoot settlements.", 403);
    let policy = { shootOtSalaryBasis: "BASE_SALARY", workingDaysPerMonth: 26, shootTravelOtMultiplier: 0.5 };
    try {
      policy = { ...policy, ...(await policyService.getPolicy(organizationId)) };
    } catch (error) {
      // Older databases may not have the newest policy columns yet. Settlement
      // rows must still load; only the suggested amount falls back to defaults.
      if (error?.code !== "P2021" && error?.code !== "P2022") throw error;
    }
    try {
      const rows = await prisma.shootSettlement.findMany({ where: { organizationId, ...(query.status && query.status !== "ALL" ? { status: query.status } : {}) }, include: { employee: { include: { salaryStructure: true } }, shootRequest: { select: { shootName: true, location: true, date: true } } }, orderBy: [{ status: "asc" }, { createdAt: "desc" }], take: 200 });
      return rows.map((row) => ({
        ...row,
        employee: row.employee ? { id: row.employee.id, firstName: row.employee.firstName, lastName: row.employee.lastName, employeeCode: row.employee.employeeCode } : null,
      }));
    } catch (error) {
      if (error?.code === "P2021" || error?.code === "P2022") return [];
      throw error;
    }
  }

  async review(id, organizationId, reviewerUserId, role, body = {}) {
    if (!REVIEWERS.includes(role)) throw fail("Only HR or an approved reviewer can review settlements.", 403);
    if (!["APPROVED", "REJECTED"].includes(body.status)) throw fail("Choose approve or reject.");
    const row = await prisma.shootSettlement.findFirst({ where: { id, organizationId }, include: { employee: { include: { salaryStructure: true } } } });
    if (!row) throw fail("Shoot settlement not found.", 404);
    assertNotOwn(row, reviewerUserId);
    if (row.status !== "PENDING") throw fail(`This settlement is already ${row.status.toLowerCase()}.`, 409);
    if (body.status === "REJECTED") {
      const rejected = await prisma.shootSettlement.update({ where: { id }, data: { status: "REJECTED", overtimeStatus: "REJECTED", hrNote: clean(body.reviewNote, 1000) || null, reviewedBy: reviewerUserId, reviewedAt: new Date(), payrollStatus: "NOT_READY" } });
      await audit(organizationId, reviewerUserId, "REJECT", row, "SHOOT_SETTLEMENT_REJECTED", { reviewNote: clean(body.reviewNote, 1000) });
      await notifyEmployee(organizationId, row.employee.userId, "Shoot settlement rejected", `Your shoot settlement was rejected.${body.reviewNote ? ` ${clean(body.reviewNote, 300)}` : ""} You can submit it again.`);
      return rejected;
    }
    const policy = await policyService.getPolicy(organizationId);
    const submittedExpenseAmount = Math.round(sumItems(row.expenses) * 100) / 100;
    const approvedShootMinutes = Math.min(Math.max(0, Math.round(number(body.approvedShootMinutes, row.shootMinutes))), Math.max(0, row.shootMinutes));
    const approvedTravelOtMinutes = Math.max(0, Number(row.travelMinutes || 0));
    const requestedTravelAllowance = Object.prototype.hasOwnProperty.call(body, "travelAllowanceAmount")
      ? (typeof body.travelAllowanceAmount === "number" ? body.travelAllowanceAmount : Number.NaN)
      : number(row.travelAllowanceAmount);
    if (!Number.isFinite(requestedTravelAllowance) || requestedTravelAllowance < 0 || requestedTravelAllowance > 99999999.99) {
      throw fail("Travel allowance must be between 0 and 99,999,999.99.");
    }
    const configuredTravelAllowance = Math.round(requestedTravelAllowance * 100) / 100;
    const submittedNonTravelAllowanceAmount = sumItems((Array.isArray(row.allowances) ? row.allowances : []).filter((item) => String(item?.category || "").toLowerCase() !== "location-based travel allowance"));
    const adjustedSubmittedAllowanceAmount = submittedNonTravelAllowanceAmount + configuredTravelAllowance;
    const approvedAllowanceAmount = Math.min(Math.max(configuredTravelAllowance, Math.round(number(body.approvedAllowanceAmount, adjustedSubmittedAllowanceAmount) * 100) / 100), adjustedSubmittedAllowanceAmount);
    const approvedExpenseAmount = Math.min(Math.max(0, Math.round(number(body.approvedExpenseAmount, submittedExpenseAmount) * 100) / 100), submittedExpenseAmount);
    const salary = row.employee.salaryStructure;
    const salaryBase = policy.shootOtSalaryBasis === "MONTHLY_CTC" ? number(salary?.monthlyCtc) : number(salary?.baseSalary);
    const hourlyRate = salaryBase > 0 ? salaryBase / Number(policy.workingDaysPerMonth || 26) / 8 : 0;
    const approvedShootOtMinutes = Math.min(Math.max(0, Math.round(number(body.approvedShootOtMinutes, row.shootOvertimeMinutes))), Math.max(0, row.shootOvertimeMinutes));
    const shootOtPay = hourlyRate * (row.shootOvertimeStatus === "APPROVED" ? approvedShootOtMinutes : 0) / 60 * number(policy.shootOtMultiplier, 1.5);
    const finalOtPay = Math.round(shootOtPay * 100) / 100;
    const approved = await prisma.$transaction(async (tx) => {
      const updated = await tx.shootSettlement.update({ where: { id }, data: { status: "APPROVED", approvedShootMinutes, approvedShootOtMinutes: row.shootOvertimeStatus === "APPROVED" ? approvedShootOtMinutes : 0, approvedTravelOtMinutes, approvedTravelOtAmount: null, approvedAllowanceAmount, approvedExpenseAmount, travelAllowanceAmount: configuredTravelAllowance, overtimePay: finalOtPay, recoveryLeaveStatus: row.recoveryLeaveRequested && row.recoveryLeaveEligible ? "APPROVED" : null, hrNote: clean(body.reviewNote, 1000) || null, reviewedBy: reviewerUserId, reviewedAt: new Date(), travelOvertimeStatus: "APPROVED", payrollStatus: row.shootOvertimeStatus === "PENDING" ? "NOT_READY" : "READY" } });
      if (row.recoveryLeaveRequested && row.recoveryLeaveEligible && row.recoveryLeaveDate) {
        const leaveType = await tx.leaveType.upsert({ where: { organizationId_code: { organizationId, code: "RECOVERY" } }, update: { name: "Recovery Leave", isPaid: true, isActive: true }, create: { organizationId, name: "Recovery Leave", code: "RECOVERY", daysAllowed: 365, isPaid: true, isActive: true } });
        const existingLeave = await tx.leaveRequest.findFirst({ where: { organizationId, employeeId: row.employeeId, leaveTypeId: leaveType.id, startDate: row.recoveryLeaveDate, endDate: row.recoveryLeaveDate, reason: { contains: row.id } }, select: { id: true } });
        if (!existingLeave) await tx.leaveRequest.create({ data: { organizationId, employeeId: row.employeeId, leaveTypeId: leaveType.id, startDate: row.recoveryLeaveDate, endDate: row.recoveryLeaveDate, totalDays: 1, reason: `Recovery Leave from shoot settlement ${row.id}`, status: "APPROVED", reviewedBy: reviewerUserId, reviewNote: "Approved with shoot settlement" } });
      }
      return updated;
    });
    await audit(organizationId, reviewerUserId, "APPROVE", row, "SHOOT_SETTLEMENT_APPROVED", { approvedShootMinutes, approvedAllowanceAmount, approvedExpenseAmount, configuredTravelAllowance });
    await notifyEmployee(organizationId, row.employee.userId, "Shoot settlement approved", `Your shoot settlement was approved. ${hmLabel(approvedTravelOtMinutes)} of travel time was added to your OT balance.`);
    return approved;
  }

  async reviewOvertime(id, organizationId, reviewerUserId, role, body = {}) {
    if (!REVIEWERS.includes(role)) throw fail("Only HR or an approved reviewer can review overtime.", 403);
    if (body.kind === "TRAVEL") throw fail("Travel time is record-only and is not overtime.", 422);
    if (body.kind !== "SHOOT") throw fail("Choose shoot overtime.");
    if (!["APPROVED", "REJECTED"].includes(body.status)) throw fail("Choose approve or reject for overtime.");
    const row = await prisma.shootSettlement.findFirst({ where: { id, organizationId }, include: { employee: { select: { userId: true } } } });
    if (!row) throw fail("Shoot settlement not found.", 404);
    assertNotOwn(row, reviewerUserId);
    if (row.status === "REJECTED") throw fail("The settlement is rejected.", 409);
    if (row.payrollStatus === "PROCESSED") throw fail("This shoot OT has already been processed in payroll and cannot be corrected.", 409);
    if (row.shootOvertimeStatus !== "PENDING") throw fail(`This shoot overtime is already ${row.shootOvertimeStatus.toLowerCase()}.`, 409);
    const reviewNote = clean(body.reviewNote, 1000);
    if (body.status === "REJECTED" && !reviewNote) throw fail("Enter a reason when rejecting overtime.");
    const policy = await policyService.getPolicy(organizationId);
    const salary = await prisma.employee.findFirst({ where: { id: row.employeeId, organizationId }, select: { salaryStructure: true } });
    const approvedShootOtMinutes = body.status === "APPROVED" ? Math.min(Math.max(0, Math.round(number(body.approvedShootOtMinutes, row.shootOvertimeMinutes))), Math.max(0, row.shootOvertimeMinutes)) : 0;
    const salaryBase = policy.shootOtSalaryBasis === "MONTHLY_CTC" ? number(salary?.salaryStructure?.monthlyCtc) : number(salary?.salaryStructure?.baseSalary);
    const hourlyRate = salaryBase > 0 ? salaryBase / Number(policy.workingDaysPerMonth || 26) / 8 : 0;
    const overtimePay = body.status === "APPROVED" ? Math.round((hourlyRate * (approvedShootOtMinutes / 60) * number(policy.shootOtMultiplier, 1.5)) * 100) / 100 : 0;
    const nextOverallStatus = body.status;
    const updated = await prisma.shootSettlement.update({ where: { id }, data: { overtimeStatus: nextOverallStatus, approvedShootOtMinutes, approvedTravelOtMinutes: Math.max(0, Number(row.approvedTravelOtMinutes ?? row.travelMinutes ?? 0)), approvedTravelOtAmount: null, overtimePay, shootOvertimeStatus: body.status, shootOvertimeReviewNote: reviewNote || null, shootOvertimeReviewedBy: reviewerUserId, shootOvertimeReviewedAt: new Date(), travelOvertimeStatus: "APPROVED", payrollStatus: row.status === "APPROVED" ? "READY" : row.payrollStatus } });
    const approved = body.status === "APPROVED";
    await audit(organizationId, reviewerUserId, approved ? "APPROVE" : "REJECT", row, approved ? "SHOOT_OT_APPROVED" : "SHOOT_OT_REJECTED", { approvedShootOtMinutes, reviewNote });
    await notifyEmployee(organizationId, row.employee?.userId, `Shoot overtime ${approved ? "approved" : "rejected"}`, approved ? "Your shoot overtime was approved." : `Your shoot overtime was rejected. ${reviewNote.slice(0, 300)}`);
    return updated;
  }
}

module.exports = new ShootSettlementService();

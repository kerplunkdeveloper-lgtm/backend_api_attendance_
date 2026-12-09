const prisma = require("../config/database");
const policyService = require("./policy.service");
const auditService = require("./audit.service");
const notificationService = require("./notification.service");
const { getPayrollPeriod, resolveDayBasis } = require("../utils/payrollCycle");

const REVIEWERS = ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"];
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const clean = (value, max = 1000) => String(value || "").trim().slice(0, max);
const number = (value, fallback = 0) => {
  const result = Number(value);
  return Number.isFinite(result) ? result : fallback;
};
const dateOnly = (value) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const parsed = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return parsed.toISOString().slice(0, 10) === match[0] ? parsed : null;
};
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const defaultTravelHours = (name) => ({ chennai: 4, salem: 5, namakkal: 6, yercaud: 6, coimbatore: 8 })[String(name || "").trim().toLowerCase()] ?? null;

const shiftHours = (shift) => {
  let minutes = number(shift?.totalWorkingMinutes);
  if (minutes <= 0) {
    const parse = (value) => {
      const match = /^(\d{1,2}):(\d{2})/.exec(String(value || ""));
      return match ? Number(match[1]) * 60 + Number(match[2]) : null;
    };
    const start = parse(shift?.startTime);
    const end = parse(shift?.endTime);
    if (start !== null && end !== null) {
      minutes = end - start;
      if (minutes <= 0) minutes += 1440;
    }
  }
  if (shift?.breakIncluded) minutes -= number(shift.breakMinutes);
  if (shift?.lunchIncluded) minutes -= number(shift.lunchMinutes);
  return Math.max(0.25, round2((minutes || 480) / 60));
};

const includeRequest = {
  branch: { select: { id: true, name: true, address: true, latitude: true, longitude: true, travelHours: true } },
  history: { orderBy: { createdAt: "asc" } },
};

class TravelAllowanceService {
  async locations(organizationId) {
    const policy = await policyService.getPolicy(organizationId);
    let locations;
    try {
      locations = await prisma.branch.findMany({
        where: { organizationId, isTravelDestination: true },
        select: { id: true, name: true, address: true, latitude: true, longitude: true, travelHours: true },
        orderBy: { name: "asc" },
      });
    } catch (error) {
      if (error?.code !== "P2022") throw error;
      locations = (await prisma.branch.findMany({
        where: { organizationId },
        select: { id: true, name: true, address: true, latitude: true, longitude: true },
        orderBy: { name: "asc" },
      })).map((branch) => ({ ...branch, travelHours: defaultTravelHours(branch.name) }));
    }
    return { enabled: policy.travelAllowanceEnabled, multiplier: policy.travelAllowanceMultiplier, locations };
  }

  async saveLocations(organizationId, body = {}) {
    if (!Array.isArray(body.locations)) throw fail("Submit the location travel-hour settings.");
    const seen = new Set();
    const rows = body.locations.map((item) => {
      const branchId = String(item?.branchId || "");
      if (!branchId || seen.has(branchId)) throw fail("Each branch must be selected once.");
      seen.add(branchId);
      if (item.travelHours === null || item.travelHours === "") return { branchId, travelHours: null };
      const travelHours = Number(item.travelHours);
      if (!Number.isFinite(travelHours) || travelHours < 0.25 || travelHours > 24) {
        throw fail("Travel hours must be between 0.25 and 24.");
      }
      return { branchId, travelHours: round2(travelHours) };
    });
    const owned = await prisma.branch.findMany({
      where: { organizationId, id: { in: rows.map((row) => row.branchId) } },
      select: { id: true },
    });
    if (owned.length !== rows.length) throw fail("One or more locations do not belong to this company.", 404);
    try {
      await prisma.$transaction(rows.map(({ branchId, travelHours }) => prisma.branch.updateMany({
        where: { id: branchId, organizationId },
        data: { travelHours, isTravelDestination: true },
      })));
    } catch (error) {
      if (error?.code === "P2022") throw fail("Apply the latest database migrations before saving branch travel hours.", 503);
      throw error;
    }
    return this.locations(organizationId);
  }

  async removeLocation(organizationId, branchId) {
    const result = await prisma.branch.updateMany({
      where: { id: branchId, organizationId },
      data: { isTravelDestination: false, travelHours: null },
    });
    if (!result.count) throw fail("Travel destination was not found for this company.", 404);
    return this.locations(organizationId);
  }

  async _calculation(organizationId, employeeId, branchId, travelDate, hoursOverride) {
    const [employee, branchResult, policy] = await Promise.all([
      prisma.employee.findFirst({
        where: { id: employeeId, organizationId, deletedAt: null },
        select: {
          id: true,
          firstName: true,
          employeeCode: true,
          salaryStructure: { select: { baseSalary: true, monthlyCtc: true, annualCtc: true } },
          shift: { select: { totalWorkingMinutes: true, startTime: true, endTime: true, breakMinutes: true, lunchMinutes: true, breakIncluded: true, lunchIncluded: true } },
        },
      }),
      (async () => {
        try {
          return { ...(await prisma.branch.findFirst({ where: { id: branchId, organizationId, isTravelDestination: true }, select: { id: true, name: true, travelHours: true } })), schemaSupportsTravelHours: true };
        } catch (error) {
          if (error?.code !== "P2022") throw error;
          const branch = await prisma.branch.findFirst({ where: { id: branchId, organizationId }, select: { id: true, name: true } });
          return branch ? { ...branch, travelHours: defaultTravelHours(branch.name), schemaSupportsTravelHours: false } : null;
        }
      })(),
      policyService.getPolicy(organizationId),
    ]);
    const branch = branchResult;
    if (!employee) throw fail("Employee profile or salary record was not found.", 404);
    if (!branch) throw fail("Choose a location configured for this company.", 404);
    if (!policy.travelAllowanceEnabled) throw fail("Travel allowance is currently disabled by your company.", 403);
    const travelHours = number(hoursOverride ?? branch.travelHours);
    if (travelHours <= 0) throw fail("Travel hours have not been configured for this location.", 422);
    const salary = employee.salaryStructure;
    const monthlySalary = number(salary?.baseSalary) > 0
      ? number(salary.baseSalary)
      : number(salary?.monthlyCtc) > 0 ? number(salary.monthlyCtc) : number(salary?.annualCtc) / 12;
    if (monthlySalary <= 0) throw fail("A monthly salary must be configured before calculating travel allowance.", 422);
    const day = new Date(travelDate);
    const period = getPayrollPeriod(day.getUTCMonth() + 1, day.getUTCFullYear(), policy.payrollCycleStartDay, policy.payrollCycleEndDay);
    const payrollDays = resolveDayBasis(policy.payrollDayBasis, period, policy.workingDaysPerMonth);
    const dailyWorkingHours = shiftHours(employee.shift);
    const multiplier = number(policy.travelAllowanceMultiplier, 1);
    const allowanceAmount = round2((monthlySalary / payrollDays / dailyWorkingHours) * travelHours * multiplier);
    return {
      employee,
      branch,
      travelHours,
      monthlySalary,
      payrollDays,
      dailyWorkingHours,
      multiplier,
      allowanceAmount,
      period,
    };
  }

  async calculateForEmployee(organizationId, employeeId, branchId, travelDate) {
    return this._calculation(organizationId, employeeId, branchId, travelDate, null);
  }

  async preview(userId, organizationId, branchId, dateValue) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId, deletedAt: null }, select: { id: true } });
    if (!employee) throw fail("Your employee profile could not be found.", 404);
    const date = dateOnly(dateValue || new Date().toISOString().slice(0, 10));
    if (!date) throw fail("Travel date must use YYYY-MM-DD format.");
    const result = await this._calculation(organizationId, employee.id, branchId, date, null);
    return this._previewPayload(result, date);
  }

  _previewPayload(result, travelDate) {
    return {
      branchId: result.branch.id,
      locationName: result.branch.name,
      travelDate,
      travelHours: result.travelHours,
      monthlySalary: result.monthlySalary,
      payrollDays: result.payrollDays,
      dailyWorkingHours: result.dailyWorkingHours,
      multiplier: result.multiplier,
      allowanceAmount: result.allowanceAmount,
      formula: "Monthly base salary ÷ payroll days ÷ daily working hours × location travel hours × multiplier",
    };
  }

  async create(userId, organizationId, body = {}) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId, deletedAt: null }, select: { id: true } });
    if (!employee) throw fail("Your employee profile could not be found.", 404);
    const travelDate = dateOnly(body.travelDate);
    if (!travelDate) throw fail("Travel date must use YYYY-MM-DD format.");
    const purpose = clean(body.purpose);
    if (purpose.length < 3) throw fail("Enter a purpose for the travel.");
    const result = await this._calculation(organizationId, employee.id, String(body.branchId || ""), travelDate, null);
    const linkedShootSettlement = await prisma.shootSettlement.findFirst({
      where: { organizationId, employeeId: employee.id, shootDate: travelDate, travelBranchId: result.branch.id, status: { not: "REJECTED" } },
      select: { id: true },
    });
    if (linkedShootSettlement) throw fail("This trip is already included in a shoot settlement.", 409);
    const existing = await prisma.travelAllowanceRequest.findUnique({
      where: { employeeId_branchId_travelDate: { employeeId: employee.id, branchId: result.branch.id, travelDate } },
      select: { id: true, status: true },
    });
    if (existing && existing.status !== "REJECTED") throw fail("A travel allowance request already exists for this employee, location and date.", 409);
    const data = {
      organizationId,
      employeeId: employee.id,
      branchId: result.branch.id,
      travelDate,
      locationName: result.branch.name,
      purpose,
      travelHours: result.travelHours,
      monthlySalarySnapshot: result.monthlySalary,
      payrollDaysSnapshot: result.payrollDays,
      workingHoursSnapshot: result.dailyWorkingHours,
      multiplierSnapshot: result.multiplier,
      allowanceAmount: result.allowanceAmount,
      status: "PENDING",
      completedAt: null,
      reviewedBy: null,
      reviewedAt: null,
      reviewNote: null,
      paidAt: null,
      payslipId: null,
    };
    const request = existing
      ? await prisma.travelAllowanceRequest.update({ where: { id: existing.id }, data })
      : await prisma.travelAllowanceRequest.create({ data });
    await prisma.travelAllowanceReview.create({
      data: { requestId: request.id, actorId: userId, action: existing ? "RESUBMITTED" : "CREATED", note: "Travel request saved" },
    });
    return prisma.travelAllowanceRequest.findFirst({ where: { id: request.id, organizationId }, include: includeRequest });
  }

  async complete(userId, organizationId, requestId) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId, deletedAt: null }, select: { id: true } });
    if (!employee) throw fail("Your employee profile could not be found.", 404);
    const request = await prisma.travelAllowanceRequest.findFirst({
      where: { id: requestId, organizationId, employeeId: employee.id },
      include: { branch: { select: { id: true, name: true } } },
    });
    if (!request) throw fail("Travel allowance request not found.", 404);
    if (request.status !== "PENDING") throw fail("Only a pending travel request can be completed.", 409);
    const todayKey = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    if (new Date(request.travelDate).toISOString().slice(0, 10) > todayKey) {
      throw fail("Complete the travel after the selected travel date.", 422);
    }
    const result = await this._calculation(organizationId, employee.id, request.branchId, request.travelDate, request.travelHours);
    const updated = await prisma.$transaction(async (tx) => {
      const completed = await tx.travelAllowanceRequest.update({
        where: { id: request.id },
        data: {
          locationName: request.branch?.name || request.locationName,
          monthlySalarySnapshot: result.monthlySalary,
          payrollDaysSnapshot: result.payrollDays,
          workingHoursSnapshot: result.dailyWorkingHours,
          multiplierSnapshot: result.multiplier,
          allowanceAmount: result.allowanceAmount,
          status: "COMPLETED",
          completedAt: new Date(),
        },
      });
      await tx.travelAllowanceReview.create({ data: { requestId: request.id, actorId: userId, action: "COMPLETED", note: "Employee submitted completed travel for review" } });
      return completed;
    });
    await auditService.logAction({ organizationId, userId, action: "SUBMIT", entity: "TRAVEL_ALLOWANCE", entityId: request.id, employeeId: employee.id, eventType: "TRAVEL_ALLOWANCE_COMPLETED", details: { branchId: request.branchId, travelDate: request.travelDate, allowanceAmount: result.allowanceAmount } });
    await notificationService.notifyReviewersOfRequest({ organizationId, employeeId: employee.id, title: "Travel allowance approval required", summary: `submitted a completed trip to ${request.locationName} for approval.`, type: "APPROVAL" });
    return prisma.travelAllowanceRequest.findFirst({ where: { id: updated.id, organizationId }, include: includeRequest });
  }

  async mine(userId, organizationId) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId }, select: { id: true } });
    if (!employee) return [];
    return prisma.travelAllowanceRequest.findMany({
      where: { organizationId, employeeId: employee.id },
      include: includeRequest,
      orderBy: [{ travelDate: "desc" }, { createdAt: "desc" }],
      take: 200,
    });
  }

  async list(organizationId, role, status) {
    if (!REVIEWERS.includes(role)) throw fail("Only Manager, HR or an administrator can review travel allowances.", 403);
    const valid = ["PENDING", "COMPLETED", "APPROVED", "REJECTED", "PAID"];
    const whereStatus = status && status !== "ALL" ? String(status).toUpperCase() : null;
    if (whereStatus && !valid.includes(whereStatus)) throw fail("Choose a valid travel allowance status.");
    return prisma.travelAllowanceRequest.findMany({
      where: { organizationId, ...(whereStatus ? { status: whereStatus } : {}) },
      include: {
        ...includeRequest,
        employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, userId: true, departmentId: true, branchId: true } },
      },
      orderBy: [{ status: "asc" }, { travelDate: "desc" }],
      take: 500,
    });
  }

  async review(requestId, organizationId, reviewerId, role, body = {}) {
    if (!REVIEWERS.includes(role)) throw fail("Only Manager, HR or an administrator can review travel allowances.", 403);
    const status = String(body.status || "").toUpperCase();
    if (!["APPROVED", "REJECTED"].includes(status)) throw fail("Choose approve or reject.");
    const request = await prisma.travelAllowanceRequest.findFirst({
      where: { id: requestId, organizationId },
      include: { employee: { select: { id: true, userId: true } } },
    });
    if (!request) throw fail("Travel allowance request not found.", 404);
    if (request.employee?.userId === reviewerId) throw fail("You cannot review your own travel allowance.", 403);
    if (request.status !== "COMPLETED") throw fail("Only completed travel requests can be approved or rejected.", 409);
    const note = clean(body.reviewNote, 1000) || null;
    if (status === "REJECTED" && !note) throw fail("Enter a reason when rejecting a travel allowance.");
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.travelAllowanceRequest.update({
        where: { id: request.id },
        data: { status, reviewedBy: reviewerId, reviewedAt: new Date(), reviewNote: note },
      });
      await tx.travelAllowanceReview.create({ data: { requestId, actorId: reviewerId, action: status, note } });
      return updated;
    });
    await auditService.logAction({ organizationId, userId: reviewerId, action: status === "APPROVED" ? "APPROVE" : "REJECT", entity: "TRAVEL_ALLOWANCE", entityId: request.id, employeeId: request.employeeId, eventType: `TRAVEL_ALLOWANCE_${status}`, details: { allowanceAmount: Number(request.allowanceAmount), reviewNote: note } });
    if (request.employee?.userId) {
      try {
        await notificationService.createNotification({ organizationId, userId: request.employee.userId, title: status === "APPROVED" ? "Travel allowance approved" : "Travel allowance rejected", message: status === "APPROVED" ? `Your ${request.locationName} travel allowance of ₹${Number(request.allowanceAmount).toFixed(2)} was approved and will be included in payroll.` : `Your ${request.locationName} travel allowance was rejected. ${note || ""}`, type: "PAYROLL" });
      } catch (error) { console.warn("[TravelAllowance] notification failed:", error.message); }
    }
    return prisma.travelAllowanceRequest.findFirst({ where: { id: result.id, organizationId }, include: includeRequest });
  }
}

module.exports = new TravelAllowanceService();

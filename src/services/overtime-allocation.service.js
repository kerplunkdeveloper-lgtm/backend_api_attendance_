const prisma = require("../config/database");
const policyService = require("./policy.service");
const { getPayrollPeriod } = require("../utils/payrollCycle");

const REVIEWERS = ["SUPER_ADMIN", "COMPANY_ADMIN", "FINANCE_PAYROLL_ADMIN", "MANAGER", "HR"];
const MINUTES_PER_LEAVE_DAY = 8 * 60;
const OT_LEAVE_CODE = "OTL";
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const int = (value) => Math.max(0, Math.round(Number(value) || 0));

class OvertimeAllocationService {
  async employee(userId, organizationId) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId, deletedAt: null }, select: { id: true, firstName: true, lastName: true, employeeCode: true } });
    if (!employee) throw fail("Employee profile not found", 404);
    return employee;
  }

  async period(organizationId, month, year) {
    const policy = await policyService.getPolicy(organizationId);
    return getPayrollPeriod(Number(month), Number(year), policy.payrollCycleStartDay, policy.payrollCycleEndDay);
  }

  async approvedMinutes(organizationId, employeeId, month, year) {
    const period = await this.period(organizationId, month, year);
    const requests = await prisma.overtimeRequest.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        // Shoot Travel OT is added to the balance in its own date-scoped query
        // below so it remains visible even when it has no attendance relation.
        sourceShootRequestId: null,
        AND: [
          // Manager credits are included by the dedicated query below. Keeping
          // them out of this attendance query avoids losing rows without an
          // attendance relation when the monthly balance is calculated.
          { NOT: { reason: { startsWith: "Manager adjustment:" } } },
          {
            OR: [
              { attendance: { date: { gte: period.start, lte: period.end } } },
              { attendanceId: null, plannedDate: { gte: period.start, lte: period.end } },
            ],
          },
          {
            OR: [
              // Legacy claims and manager adjustments don't use a separate OT session.
              { plannedStartTime: null },
              // Planned requests count only after the separate OT session closes.
              { plannedStartTime: { not: null }, otCheckIn: { not: null }, otCheckOut: { not: null } },
            ],
          },
        ],
      },
      select: { attendanceId: true, approvedMinutes: true, requestedMinutes: true, attendance: { select: { wfhNote: true } } },
    });
    const travelRequests = await prisma.overtimeRequest.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        sourceShootRequestId: { not: null },
        plannedDate: { gte: period.start, lte: period.end },
      },
      select: { sourceShootRequestId: true, approvedMinutes: true, requestedMinutes: true },
    });
    const managerAdjustments = await prisma.overtimeRequest.findMany({
      where: {
        organizationId,
        employeeId,
        status: "APPROVED",
        reason: { startsWith: "Manager adjustment:" },
        plannedDate: { gte: period.start, lte: period.end },
      },
      select: { approvedMinutes: true, requestedMinutes: true },
    });
    const requestAttendanceIds = [...new Set(requests.map((row) => row.attendanceId))];
    const unrequestedAttendance = await prisma.attendance.aggregate({
      where: { organizationId, employeeId, date: { gte: period.start, lte: period.end }, wfhNote: { not: { startsWith: "SHOOT:" } }, ...(requestAttendanceIds.length ? { id: { notIn: requestAttendanceIds } } : {}) },
      _sum: { overtimeMinutes: true },
    });
    const regularMinutes = requests.reduce((sum, row) => row.attendance?.wfhNote?.startsWith("SHOOT:") ? sum : sum + Number(row.approvedMinutes ?? row.requestedMinutes ?? 0), 0) + Number(unrequestedAttendance._sum.overtimeMinutes || 0);
    const settlements = await prisma.shootSettlement.findMany({
      where: { organizationId, employeeId, status: "APPROVED", shootDate: { gte: period.start, lte: period.end } },
      select: { shootRequestId: true, approvedShootOtMinutes: true, approvedTravelOtMinutes: true, payrollStatus: true },
    });
    const adjustmentMinutes = managerAdjustments.reduce((sum, row) => {
      const approved = Number(row.approvedMinutes || 0);
      // A manager adjustment is an immediate credit. Some older rows stored a
      // zero approvedMinutes value, so use the credited request amount when it
      // is missing or zero.
      return sum + (approved > 0 ? approved : Number(row.requestedMinutes || 0));
    }, 0);
    const travelRequestMinutes = travelRequests.reduce((sum, row) => sum + Number(row.approvedMinutes ?? row.requestedMinutes ?? 0), 0);
    const travelShootIds = new Set(travelRequests.map((row) => row.sourceShootRequestId).filter(Boolean));
    const settlementMinutes = settlements.reduce((sum, row) => {
      // A shoot can have both its auto-created Travel OT request and a legacy
      // settlement credit. Keep the source-linked OT request as the one credit.
      const travelMinutes = travelShootIds.has(row.shootRequestId) ? 0 : Number(row.approvedTravelOtMinutes || 0);
      const shootMinutes = row.payrollStatus === "READY" || row.payrollStatus === "PROCESSED"
        ? Number(row.approvedShootOtMinutes || 0)
        : 0;
      return sum + travelMinutes + shootMinutes;
    }, 0);
    return { period, approvedMinutes: regularMinutes + travelRequestMinutes + adjustmentMinutes + settlementMinutes };
  }

  async mine(userId, organizationId, month, year) {
    const employee = await this.employee(userId, organizationId);
    const totals = await this.approvedMinutes(organizationId, employee.id, month, year);
    const allocation = await prisma.overtimeAllocation.findUnique({ where: { employeeId_month_year: { employeeId: employee.id, month: Number(month), year: Number(year) } } });
    const policy = await policyService.getPolicy(organizationId);
    return { month: Number(month), year: Number(year), employee, approvedMinutes: totals.approvedMinutes, period: totals.period, allocation, cashPayoutEnabled: policy.otCashPayoutEnabled !== false };
  }

  async submit(userId, organizationId, body = {}) {
    const employee = await this.employee(userId, organizationId);
    const month = Number(body.month); const year = Number(body.year);
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year)) throw fail("Choose a valid payroll month and year.");
    const totals = await this.approvedMinutes(organizationId, employee.id, month, year);
    const locked = await prisma.payslip.findFirst({ where: { organizationId, employeeId: employee.id, month, year }, select: { id: true, status: true } });
    if (locked) throw fail("Payroll for this month has already been generated and cannot be changed.", 409);
    const existing = await prisma.overtimeAllocation.findUnique({ where: { employeeId_month_year: { employeeId: employee.id, month, year } } });
    const permissionMinutes = int(body.permissionMinutes);
    const leaveMinutes = int(body.leaveMinutes);
    const compOffMinutes = int(body.compOffMinutes);
    const settledPermissionMinutes = existing?.settledPermissionMinutes ?? (existing?.status === "APPROVED" ? existing.permissionMinutes : 0);
    const settledLeaveMinutes = existing?.settledLeaveMinutes ?? (existing?.status === "APPROVED" ? existing.leaveMinutes : 0);
    const settledCompOffMinutes = existing?.settledCompOffMinutes ?? (existing?.status === "APPROVED" ? existing.compOffMinutes : 0);
    if (permissionMinutes < settledPermissionMinutes || leaveMinutes < settledLeaveMinutes || compOffMinutes < settledCompOffMinutes) {
      throw fail("Already approved OT claims cannot be reduced. You can submit additional leave or comp-off before payroll.", 409);
    }
    if (permissionMinutes + leaveMinutes + compOffMinutes > totals.approvedMinutes) throw fail(`Your allocation cannot exceed ${totals.approvedMinutes} approved overtime minutes.`);
    if (leaveMinutes % 240 !== 0 || compOffMinutes % 240 !== 0) throw fail("Leave and comp-off must be selected in half-day (4 hour) steps.");
    const data = { organizationId, employeeId: employee.id, month, year, approvedMinutes: totals.approvedMinutes, permissionMinutes, leaveMinutes, compOffMinutes, cashMinutes: totals.approvedMinutes - permissionMinutes - leaveMinutes - compOffMinutes, status: "PENDING", employeeNote: String(body.employeeNote || "").trim().slice(0, 500) || null, reviewNote: null, reviewedBy: null, reviewedAt: null, lockedAt: null, settledPermissionMinutes: existing?.settledPermissionMinutes ?? (existing?.status === "APPROVED" ? existing.permissionMinutes : null), settledLeaveMinutes: existing?.settledLeaveMinutes ?? (existing?.status === "APPROVED" ? existing.leaveMinutes : null), settledCompOffMinutes: existing?.settledCompOffMinutes ?? (existing?.status === "APPROVED" ? existing.compOffMinutes : null), settledCashMinutes: existing?.settledCashMinutes ?? (existing?.status === "APPROVED" ? existing.cashMinutes : null) };
    return prisma.overtimeAllocation.upsert({ where: { employeeId_month_year: { employeeId: employee.id, month, year } }, update: data, create: data });
  }

  async list(organizationId, role, query = {}) {
    if (!REVIEWERS.includes(role)) throw fail("Only HR or an approved reviewer can review overtime choices.", 403);
    const where = { organizationId, ...(query.month ? { month: Number(query.month) } : {}), ...(query.year ? { year: Number(query.year) } : {}), ...(query.status && query.status !== "ALL" ? { status: query.status } : {}) };
    return prisma.overtimeAllocation.findMany({ where, include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } }, orderBy: [{ status: "asc" }, { updatedAt: "desc" }], take: 500 });
  }

  async review(id, organizationId, reviewerUserId, role, body = {}) {
    if (!REVIEWERS.includes(role)) throw fail("Only HR or an approved reviewer can review overtime choices.", 403);
    if (!["APPROVED", "REJECTED"].includes(body.status)) throw fail("Choose approve or reject.");
    const row = await prisma.overtimeAllocation.findFirst({ where: { id, organizationId }, include: { employee: { select: { id: true, userId: true } } } });
    if (!row) throw fail("Overtime choice not found.", 404);
    if (row.status !== "PENDING") throw fail(`This overtime choice is already ${row.status.toLowerCase()}.`, 409);
    const totals = await this.approvedMinutes(organizationId, row.employeeId, row.month, row.year);
    if (totals.approvedMinutes !== row.approvedMinutes) throw fail("Approved overtime changed. Ask the employee to resubmit the monthly choice.", 409);
    const locked = await prisma.payslip.findFirst({ where: { organizationId, employeeId: row.employeeId, month: row.month, year: row.year }, select: { id: true } });
    if (locked) throw fail("Payroll has already been generated for this month.", 409);
    if (body.status === "REJECTED") return prisma.overtimeAllocation.update({ where: { id }, data: { status: "REJECTED", reviewNote: String(body.reviewNote || "").trim().slice(0, 500) || null, reviewedBy: reviewerUserId, reviewedAt: new Date() } });
    return prisma.$transaction(async (tx) => {
      const previousCompOffMinutes = row.settledCompOffMinutes ?? 0;
      const previousLeaveMinutes = row.settledLeaveMinutes ?? 0;
      const compOffDelta = row.compOffMinutes - previousCompOffMinutes;
      const leaveDelta = row.leaveMinutes - previousLeaveMinutes;
      if (compOffDelta > 0) {
        const days = compOffDelta / MINUTES_PER_LEAVE_DAY;
        const balance = await tx.compOffBalance.upsert({ where: { employeeId: row.employeeId }, update: { creditedDays: { increment: days } }, create: { organizationId, employeeId: row.employeeId, creditedDays: days, usedDays: 0 } });
        await tx.compOffTransaction.create({ data: { compOffBalanceId: balance.id, type: "CREDIT", days, reason: `OT conversion ${row.month}/${row.year}`, createdBy: reviewerUserId } });
      }
      if (leaveDelta > 0) {
        let leaveType = await tx.leaveType.findFirst({ where: { organizationId, code: OT_LEAVE_CODE } });
        if (leaveType?.isActive === false) {
          leaveType = await tx.leaveType.update({ where: { id: leaveType.id }, data: { isActive: true, isPaid: true, name: "OT Leave" } });
        }
        if (!leaveType) {
          leaveType = await tx.leaveType.create({
            data: {
              organizationId,
              name: "OT Leave",
              code: OT_LEAVE_CODE,
              daysAllowed: 0,
              isPaid: true,
              isActive: true,
            },
          });
        }
        await tx.leaveBalance.upsert({ where: { employeeId_leaveTypeId_year: { employeeId: row.employeeId, leaveTypeId: leaveType.id, year: row.year } }, update: { allocatedDays: { increment: leaveDelta / MINUTES_PER_LEAVE_DAY } }, create: { organizationId, employeeId: row.employeeId, leaveTypeId: leaveType.id, year: row.year, allocatedDays: leaveDelta / MINUTES_PER_LEAVE_DAY, usedDays: 0 } });
      }
      return tx.overtimeAllocation.update({ where: { id }, data: { status: "APPROVED", settledPermissionMinutes: row.permissionMinutes, settledLeaveMinutes: row.leaveMinutes, settledCompOffMinutes: row.compOffMinutes, settledCashMinutes: row.cashMinutes, reviewNote: String(body.reviewNote || "").trim().slice(0, 500) || null, reviewedBy: reviewerUserId, reviewedAt: new Date() } });
    });
  }
}

module.exports = new OvertimeAllocationService();

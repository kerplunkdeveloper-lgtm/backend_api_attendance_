const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, installModule } = require("./helpers/mockPrisma");

const organizationId = "org-shoot-travel-test";
const employeeId = "employee-shoot-travel-test";
const employeeUserId = "employee-user-shoot-travel-test";
const reviewerUserId = "manager-shoot-travel-test";
const branchId = "branch-shoot-travel-test";
const shootRequestId = "shoot-request-travel-test";
const shootDate = new Date("2026-11-15T00:00:00.000Z");
const monthlySalary = 48000;
const policy = {
  travelAllowanceEnabled: true,
  travelAllowanceMultiplier: 1,
  payrollCycleStartDay: 1,
  payrollCycleEndDay: 31,
  payrollDayBasis: "ACTUAL_DAYS",
  workingDaysPerMonth: 26,
  shootRecoveryEnabled: false,
  shootOtSalaryBasis: "BASE_SALARY",
  shootOtMultiplier: 1.5,
  otCashPayoutEnabled: true,
  requireOtApproval: false,
  monthlyPermissionHours: 3,
  pauseDeductionSalaryBasis: "BASE_SALARY",
  maxLatesBeforeDeduction: 3,
  lateDeductionPercent: 0.25,
  halfDaySalaryMode: "HALF_DAY_RATE",
  halfDayThresholdMinutes: 240,
  breakDeductionEnabled: false,
  lunchDeductionEnabled: false,
  breakDeductionMethod: "HOURLY_RATE",
  lunchDeductionMethod: "HOURLY_RATE",
  maxPauseDeductionPerDay: 0,
};
const employee = {
  id: employeeId,
  userId: employeeUserId,
  organizationId,
  firstName: "Test",
  lastName: "Employee",
  employeeCode: "TEST-TRAVEL-1",
  dateOfJoining: new Date("2025-01-01T00:00:00.000Z"),
  salaryStructure: { baseSalary: monthlySalary, monthlyCtc: monthlySalary, annualCtc: monthlySalary * 12, hra: 0, transport: 0, special: 0, otherAllowance: 0, pf: 0, esi: 0, professionalTax: 0, overtimeRate: 1.5 },
  shift: { totalWorkingMinutes: 480, workingDays: "1,2,3,4,5,6", startTime: "09:00", endTime: "17:00", breakMinutes: 0, lunchMinutes: 0, breakIncluded: false, lunchIncluded: false },
};

let settlement = null;
let travelOtRequests = [];
let overtimeAllocation = null;
let leaveBalanceWrite = null;
let payrollAttendances = [];
const branch = { id: branchId, name: "Chennai Test Destination", travelHours: 4 };
const db = mockPrisma({
  employee: { findFirst: async () => employee, findMany: async () => [employee] },
  travelLocation: { findFirst: async () => branch },
  shootRequest: { findFirst: async () => ({ id: shootRequestId, date: shootDate, location: "Custom Film Set" }) },
  shootSettlement: {
    findUnique: async () => settlement ? { id: settlement.id, status: settlement.status } : null,
    create: async ({ data }) => { settlement = { id: "settlement-travel-test", ...data }; return settlement; },
    findFirst: async () => settlement ? { ...settlement, employee: { ...employee, salaryStructure: employee.salaryStructure } } : null,
    update: async ({ data }) => { settlement = { ...settlement, ...data }; return settlement; },
    updateMany: async ({ data }) => { if (settlement) settlement = { ...settlement, ...data }; return { count: settlement ? 1 : 0 }; },
    findMany: async () => settlement ? [settlement] : [],
  },
  travelAllowanceRequest: { findFirst: async () => null, findMany: async () => [] },
  attendance: {
    findFirst: async () => ({ id: "attendance-test", checkIn: new Date("2026-11-15T03:30:00.000Z"), checkOut: new Date("2026-11-15T12:30:00.000Z"), workingMinutes: 540, overtimeMinutes: 0 }),
    findMany: async () => payrollAttendances,
    aggregate: async () => ({ _sum: { overtimeMinutes: 0 } }),
  },
  leaveRequest: { findMany: async () => [] },
  holiday: { findMany: async () => [] },
  companyLeave: { findMany: async () => [] },
  overtimeRequest: {
    findMany: async ({ where } = {}) => where?.sourceShootRequestId?.not === null
      ? travelOtRequests.filter((row) => row.status === "APPROVED" && row.plannedDate >= where.plannedDate.gte && row.plannedDate <= where.plannedDate.lte)
      : [],
  },
  permissionRequest: { findMany: async () => [] },
  overtimeAllocation: {
    findUnique: async () => overtimeAllocation,
    upsert: async ({ create, update }) => { overtimeAllocation = { ...(overtimeAllocation || create), ...update }; return overtimeAllocation; },
    findFirst: async () => overtimeAllocation,
    update: async ({ data }) => { overtimeAllocation = { ...overtimeAllocation, ...data }; return overtimeAllocation; },
  },
  leaveType: { findFirst: async () => ({ id: "ot-leave-type", isActive: true }), create: async ({ data }) => ({ id: "ot-leave-type", ...data }) },
  leaveBalance: { upsert: async (args) => { leaveBalanceWrite = args; return { id: "ot-leave-balance", ...args.create }; } },
  payslip: {
    findFirst: async () => null,
    count: async () => 0,
    findMany: async () => [],
    upsert: async ({ create }) => ({ id: "payslip-travel-test", ...create }),
  },
  expenseClaim: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
  $transaction: async (callback) => callback(db),
});

const noop = new Proxy({}, { get: () => async () => ({}) });
installModule(require.resolve("../src/services/policy.service"), { getPolicy: async () => ({ ...policy }), listLateComingRules: async () => [] });
installModule(require.resolve("../src/services/audit.service"), { logAction: async () => ({}) });
installModule(require.resolve("../src/services/notification.service"), noop);
installModule(require.resolve("../src/services/notification-delivery.service"), noop);
installModule(require.resolve("../src/services/loan.service"), { recoverForPayroll: async () => ({ total: 0, recoveries: [] }) });
installModule(require.resolve("../src/services/statutory.service"), { monthlyTdsForEmployee: async () => 0 });

const shootService = require("../src/services/shoot-settlement.service");
const overtimeAllocationService = require("../src/services/overtime-allocation.service");
const payrollService = require("../src/services/payroll.service");
const payrollContext = { policy: { ...policy }, lateComingRules: [], todayDate: new Date("2026-12-09T00:00:00.000Z") };
payrollService._getCalculationContext = async () => payrollContext;

describe("shoot travel settlement to payroll", () => {
  it("submits an approved shoot, approves its settlement, and includes configured travel allowance in payroll only", async () => {
    const submitted = await shootService.create(employeeUserId, organizationId, {
      shootRequestId,
      shootDate: "2026-11-15",
      shootStart: "2026-11-15T03:30:00.000Z",
      shootEnd: "2026-11-15T12:30:00.000Z",
      travelBranchId: branchId,
      employeeNote: "Test shoot travel payroll workflow",
    });

    assert.equal(submitted.status, "PENDING");
    assert.equal(submitted.travelHoursSnapshot, 4);
    assert.equal(submitted.travelAllowanceAmount, 800);
    assert.equal(submitted.travelMinutes, 240);
    assert.equal(submitted.travelOvertimeMinutes, 0);

    const approved = await shootService.review(submitted.id, organizationId, reviewerUserId, "MANAGER", { status: "APPROVED" });
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.payrollStatus, "READY");
    assert.equal(approved.approvedTravelOtMinutes, 240);
    const otBalance = await overtimeAllocationService.approvedMinutes(organizationId, employeeId, 11, 2026);
    assert.equal(otBalance.approvedMinutes, 240);

    const payroll = await payrollService.calculateEmployeePayroll(organizationId, employeeId, 11, 2026, {
      policy: { ...policy },
      lateComingRules: [],
      todayDate: new Date("2026-12-09T00:00:00.000Z"),
    });

    assert.equal(payroll.salaryBreakdown.travelAllowance, 800);
    assert.equal(payroll.salaryBreakdown.grossSalary, monthlySalary + 800);
    assert.equal(payroll.attendanceSummary.overtimeMinutes, 0);
    assert.deepEqual(payroll.approvedTravelAllowances, [{
      id: submitted.id,
      date: shootDate,
      location: branch.name,
      hours: 4,
      amount: 800,
      source: "SHOOT_SETTLEMENT",
    }]);

    const run = await payrollService.generateOrganizationPayslips(organizationId, 11, 2026);
    assert.equal(run.totalGenerated, 1);
    assert.equal(run.payslips[0].travelAllowance, 800);
    assert.deepEqual(run.payslips[0].travelAllowanceBreakdown, payroll.approvedTravelAllowances);
    assert.equal(settlement.payrollStatus, "PROCESSED");
    assert.equal(settlement.travelAllowancePayslipId, run.payslips[0].id);
    settlement = null;
  });

  it("pays regular overtime only while the policy switch is enabled", async () => {
    payrollAttendances = [{
      date: new Date("2026-11-05T00:00:00.000Z"),
      status: "PRESENT",
      checkIn: new Date("2026-11-05T03:30:00.000Z"),
      checkOut: new Date("2026-11-05T13:30:00.000Z"),
      workingMinutes: 540,
      overtimeMinutes: 60,
    }];

    const enabledPayroll = await payrollService.calculateEmployeePayroll(organizationId, employeeId, 11, 2026, {
      policy: { ...policy, otCashPayoutEnabled: true }, lateComingRules: [], todayDate: payrollContext.todayDate,
    });
    const disabledPayroll = await payrollService.calculateEmployeePayroll(organizationId, employeeId, 11, 2026, {
      policy: { ...policy, otCashPayoutEnabled: false }, lateComingRules: [], todayDate: payrollContext.todayDate,
    });

    assert.equal(enabledPayroll.attendanceSummary.overtimeMinutes, 60);
    assert.ok(enabledPayroll.salaryBreakdown.overtimePay > 0);
    assert.equal(disabledPayroll.attendanceSummary.overtimeMinutes, 0);
    assert.equal(disabledPayroll.salaryBreakdown.overtimePay, 0);
    payrollAttendances = [];
  });

  it("credits manually entered travel hours for a custom shoot location to OT balance after HR approval", async () => {
    const submitted = await shootService.create(employeeUserId, organizationId, {
      shootRequestId,
      shootDate: "2026-11-15",
      shootStart: "2026-11-15T03:30:00.000Z",
      shootEnd: "2026-11-15T12:30:00.000Z",
      travelMinutes: 240,
    });

    assert.equal(submitted.travelMinutes, 240);
    assert.equal(submitted.travelLocationName, "Custom Film Set");
    assert.equal(submitted.travelHoursSnapshot, 4);

    const approved = await shootService.review(submitted.id, organizationId, reviewerUserId, "MANAGER", { status: "APPROVED" });
    assert.equal(approved.approvedTravelOtMinutes, 240);
    const otBalance = await overtimeAllocationService.approvedMinutes(organizationId, employeeId, 11, 2026);
    assert.equal(otBalance.approvedMinutes, 240);
    const pendingAllocation = await overtimeAllocationService.submit(employeeUserId, organizationId, { month: 11, year: 2026, permissionMinutes: 0, leaveMinutes: 240, compOffMinutes: 0 });
    assert.equal(pendingAllocation.status, "PENDING");
    const approvedAllocation = await overtimeAllocationService.review(pendingAllocation.id, organizationId, reviewerUserId, "HR", { status: "APPROVED" });
    assert.equal(approvedAllocation.settledLeaveMinutes, 240);
    assert.equal(leaveBalanceWrite.create.allocatedDays, 0.5);
    settlement = null;
    overtimeAllocation = null;
    leaveBalanceWrite = null;
  });

  it("includes approved shoot Travel OT requests in the matching payroll-period balance", async () => {
    travelOtRequests = [{
      status: "APPROVED",
      sourceShootRequestId: shootRequestId,
      plannedDate: shootDate,
      approvedMinutes: 480,
      requestedMinutes: 480,
    }];

    const otBalance = await overtimeAllocationService.approvedMinutes(organizationId, employeeId, 11, 2026);
    assert.equal(otBalance.approvedMinutes, 480);
    travelOtRequests = [];
  });

  it("does not double-count Travel OT when a shoot also has a settlement credit", async () => {
    travelOtRequests = [{
      status: "APPROVED",
      sourceShootRequestId: shootRequestId,
      plannedDate: shootDate,
      approvedMinutes: 480,
      requestedMinutes: 480,
    }];
    settlement = {
      shootRequestId,
      approvedTravelOtMinutes: 480,
      approvedShootOtMinutes: 0,
      payrollStatus: "READY",
    };

    const otBalance = await overtimeAllocationService.approvedMinutes(organizationId, employeeId, 11, 2026);
    assert.equal(otBalance.approvedMinutes, 480);
    travelOtRequests = [];
    settlement = null;
  });
});

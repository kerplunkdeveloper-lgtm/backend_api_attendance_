const { it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

const empty = { findMany: async () => [] };
const attendance = Array.from({ length: 29 }, (_, i) => ({
  date: new Date(Date.UTC(2026, 10, i + 2)), status: "PRESENT",
  workingMinutes: 480, overtimeMinutes: i === 0 ? 15 : 0,
}));
mockPrisma({
  employee: { findFirst: async () => ({
    id: "employee", dateOfJoining: attendance[0].date,
    salaryStructure: { baseSalary: 40000, hra: 3000, overtimeRate: 1.5, pf: 500 },
    // This test focuses on joining-date proration and overtime. Treat every
    // fixture day as a scheduled workday so Sundays don't add separate
    // weekly-off work pay to the gross salary assertion.
    shift: { workingDays: "0,1,2,3,4,5,6" },
  }) },
  attendance: { findMany: async () => attendance },
  expenseClaim: { findMany: async () => [{ amount: 100 }] },
  leaveRequest: empty, holiday: empty, companyLeave: empty, shootSettlement: empty,
  overtimeRequest: empty, permissionRequest: empty, overtimeAllocation: { findUnique: async () => null },
});
const payroll = require("../src/services/payroll.service");
const loans = require("../src/services/loan.service");

it("reconciles the joining-month preview with minute-based OT, loan and expense", async (t) => {
  t.mock.method(loans, "recoverForPayroll", async () => ({ total: 250, recoveries: [] }));
  const result = await payroll.calculateEmployeePayroll("org", "employee", 11, 2026, {
    policy: { payrollDayBasis: "FIXED_30", payrollCycleStartDay: 1, payrollCycleEndDay: 30 },
    todayDate: new Date("2026-12-01"), lateComingRules: [],
  });
  const pay = result.salaryBreakdown;
  assert.equal(result.period.days, 29);
  assert.equal(pay.configuredBaseSalary, 40000);
  assert.equal(pay.baseSalary, 38666.67);
  assert.equal(pay.hra, 2900);
  assert.equal(pay.dailyRate, 1333.33);
  assert.equal(pay.hourlyRate, 166.67);
  assert.equal(result.attendanceSummary.overtimeHours, 0.25);
  assert.equal(pay.overtimePay, 62.50);
  assert.equal(pay.grossSalary, 41629.17);
  assert.equal(result.deductions.deductionsTotal, 750);
  assert.equal(result.netSalary, 40979.17);
});

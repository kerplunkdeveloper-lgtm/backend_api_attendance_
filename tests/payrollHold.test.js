const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects, installModule } = require("./helpers/mockPrisma");

stubSideEffects();

const mailed = [];
installModule(require.resolve("../src/services/email.service"), {
  sendPayslipDisbursedEmail: async (to) => mailed.push(to),
});
installModule(require.resolve("../src/services/whatsapp.service"), {
  sendPayslipDisbursedWhatsApp: async () => {},
});
installModule(require.resolve("../src/services/statutory.service"), {
  monthlyTdsForEmployee: async () => 0,
});

const saved = [];
const db = mockPrisma({
  payslip: {},
  employee: { findMany: async () => [{ id: "held" }, { id: "open" }] },
  expenseClaim: { updateMany: async () => ({ count: 0 }) },
  shootSettlement: { updateMany: async () => ({ count: 0 }) },
});
db.$transaction = async (work) => work({
  payslip: { upsert: async ({ update }) => { saved.push(update.status); return { id: "slip" }; } },
});

const payrollService = require("../src/services/payroll.service");

describe("payslip on hold", () => {
  it("stays on hold when the month is regenerated", async (t) => {
    db.payslip.count = async () => 0;
    db.payslip.findMany = async () => [
      { id: "s1", employeeId: "held", status: "ON_HOLD" },
      { id: "s2", employeeId: "open", status: "PENDING_APPROVAL" },
    ];
    t.mock.method(payrollService, "_getCalculationContext", async () => ({
      policy: { payrollCycleStartDay: 1, payrollCycleEndDay: 31 },
      todayDate: new Date("2030-01-01"),
    }));
    t.mock.method(payrollService, "calculateEmployeePayroll", async () => ({
      period: { workingDays: 26, start: "2026-09-01", end: "2026-09-30" },
      attendanceSummary: {},
      salaryBreakdown: {},
      deductions: { deductionsTotal: 0 },
      netSalary: 0,
    }));

    await payrollService.generateOrganizationPayslips("org-1", 9, 2026);
    assert.deepEqual(saved, ["ON_HOLD", "PENDING_APPROVAL"]);
  });

  it("batch distribution only notifies the payslips it just released", async () => {
    const earlier = { id: "old", disbursedAt: new Date("2026-10-01"), email: "old@example.com" };
    const fresh = { id: "new", disbursedAt: null, email: "new@example.com" };
    db.payslip.updateMany = async ({ data }) => { fresh.disbursedAt = data.disbursedAt; return { count: 1 }; };
    db.payslip.findMany = async ({ where }) => [earlier, fresh]
      .filter((slip) => !where.disbursedAt || slip.disbursedAt === where.disbursedAt)
      .map((slip) => ({ id: slip.id, employee: { firstName: slip.id, user: { email: slip.email } } }));

    await payrollService.disbursePayrollBatch("org-1", 9, 2026, "admin");
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(mailed, ["new@example.com"]);
  });
});

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

const loans = [
  {
    id: "loan-1",
    organizationId: "org-a",
    employeeId: "emp-1",
    amount: 5000,
    monthlyRecovery: 1000,
    outstanding: 5000,
    status: "APPROVED",
  },
];

const repayments = [];

mockPrisma({
  loanAdvance: {
    findMany: async () => loans.filter((l) => l.status === "APPROVED" && l.outstanding > 0),
    update: async ({ where, data }) => {
      const loan = loans.find((l) => l.id === where.id);
      Object.assign(loan, data);
      if (data.outstanding !== undefined) loan.outstanding = data.outstanding;
      return loan;
    },
  },
  loanRepayment: {
    findMany: async ({ where }) => repayments
      .filter((r) => r.organizationId === where.organizationId && r.employeeId === where.employeeId && r.year === where.year && r.month === where.month && r.source === where.source)
      .map((r) => ({ ...r, loan: loans.find((loan) => loan.id === r.loanId) })),
    findFirst: async ({ where }) =>
      repayments.find(
        (r) => r.loanId === where.loanId && r.organizationId === where.organizationId && r.employeeId === where.employeeId && r.year === where.year && r.month === where.month,
      ) || null,
    create: async ({ data }) => {
      await new Promise((resolve) => setImmediate(resolve));
      if (repayments.some((r) => r.loanId === data.loanId && r.year === data.year && r.month === data.month && r.source === data.source)) {
        throw Object.assign(new Error("duplicate repayment"), { code: "P2002" });
      }
      const row = { id: `repayment-${repayments.length + 1}`, ...data };
      repayments.push(row);
      return row;
    },
    update: async ({ where, data }) => {
      const row = repayments.find((repayment) => repayment.id === where.id);
      Object.assign(row, data);
      return row;
    },
  },
});

const loanService = require("../src/services/loan.service");

describe("loan payroll recovery", () => {
  it("previews recovery without writing, then posts once when committed", async () => {
    const preview = await loanService.recoverForPayroll({
      organizationId: "org-a",
      employeeId: "emp-1",
      month: 9,
      year: 2026,
      commit: false,
    });
    assert.equal(preview.total, 1000);
    assert.equal(loans[0].outstanding, 5000);
    assert.equal(repayments.length, 0);

    const posted = await loanService.recoverForPayroll({
      organizationId: "org-a",
      employeeId: "emp-1",
      month: 9,
      year: 2026,
      commit: true,
    });
    assert.equal(posted.total, 1000);
    assert.equal(loans[0].outstanding, 4000);
    assert.equal(repayments.length, 1);

    const replay = await loanService.recoverForPayroll({
      organizationId: "org-a",
      employeeId: "emp-1",
      month: 9,
      year: 2026,
      commit: true,
    });
    assert.equal(replay.total, 1000);
    assert.equal(loans[0].outstanding, 4000);
    assert.equal(repayments.length, 1);
  });

  it("reuses a closed loan's repayment for regeneration and isolates the payroll period", async () => {
    loans[0].outstanding = 0;
    loans[0].status = "CLOSED";

    const regenerated = await loanService.recoverForPayroll({
      organizationId: "org-a",
      employeeId: "emp-1",
      month: 9,
      year: 2026,
      payslipId: "regenerated-payslip",
      commit: true,
    });
    assert.equal(regenerated.total, 1000);
    assert.equal(regenerated.recoveries[0].alreadyPosted, true);
    assert.equal(repayments[0].payslipId, "regenerated-payslip");

    const nextMonth = await loanService.recoverForPayroll({
      organizationId: "org-a",
      employeeId: "emp-1",
      month: 10,
      year: 2026,
      commit: false,
    });
    assert.equal(nextMonth.total, 0);
  });

  it("handles multiple loans and concurrent regeneration without double recovery", async () => {
    loans.push({ id: "loan-2", organizationId: "org-a", employeeId: "emp-1", amount: 3000, monthlyRecovery: 1500, outstanding: 3000, status: "APPROVED" });
    const first = await loanService.recoverForPayroll({ organizationId: "org-a", employeeId: "emp-1", month: 10, year: 2026, commit: true });
    assert.equal(first.total, 1500);
    assert.equal(loans[1].outstanding, 1500);
    assert.equal(repayments.length, 2);

    const replay = await loanService.recoverForPayroll({ organizationId: "org-a", employeeId: "emp-1", month: 10, year: 2026, commit: true });
    assert.equal(replay.total, 1500);
    assert.equal(loans[1].outstanding, 1500);
    assert.equal(repayments.length, 2);

    loans.push({ id: "loan-3", organizationId: "org-a", employeeId: "emp-1", amount: 200, monthlyRecovery: 200, outstanding: 200, status: "APPROVED" });
    const concurrent = await Promise.all([
      loanService.recoverForPayroll({ organizationId: "org-a", employeeId: "emp-1", month: 11, year: 2026, commit: true }),
      loanService.recoverForPayroll({ organizationId: "org-a", employeeId: "emp-1", month: 11, year: 2026, commit: true }),
    ]);
    assert.deepEqual(concurrent.map((result) => result.total), [1700, 1700]);
    assert.equal(loans[2].outstanding, 0);
    assert.equal(repayments.filter((repayment) => repayment.loanId === "loan-3").length, 1);
  });
});

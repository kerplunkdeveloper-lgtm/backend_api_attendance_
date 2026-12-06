const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

let ownPayslipQuery;
const db = mockPrisma({
  payslip: {
    count: async () => 2,
    findMany: async (args) => {
      ownPayslipQuery = args;
      return [{ baseSalary: 38666.67, netSalary: 38666.67 }];
    },
    findFirst: async () => null,
  },
  employee: {
    findFirst: async () => ({ id: "emp-1", salaryStructure: { baseSalary: "40000" } }),
  },
});

const payrollService = require("../src/services/payroll.service");

describe("payroll", () => {
  it("blocks regenerate when the month is already APPROVED", async () => {
    await assert.rejects(
      () => payrollService.generateOrganizationPayslips("org-1", 9, 2026),
      /already approved or disbursed/
    );
  });

  it("only exposes disbursed payslips to employees", async () => {
    const [row] = await payrollService.getMyPayslips("user-1", "org-1");
    assert.equal(row.configuredBaseSalary, 40000);
    assert.equal(row.baseSalary, 38666.67);
    assert.equal(row.netSalary, 38666.67);
    assert.equal(ownPayslipQuery.where.status, "DISBURSED");
  });

  it("blocks an employee from opening an unapproved payslip", async () => {
    let detailsQuery;
    db.payslip.findFirst = async (args) => {
      detailsQuery = args;
      return null;
    };

    await assert.rejects(
      () => payrollService.getPayslipDetails("org-1", "payslip-1", "emp-1"),
      /Payslip not found/,
    );
    assert.equal(detailsQuery.where.status, "DISBURSED");
  });

  it("keeps the original monthly basic when OT changes on a partial-month slip", async (t) => {
    const slip = { id: "slip", status: "DRAFT", configuredBaseSalary: 40000,
      baseSalary: 38666.67, allowancesTotal: 1000, deductionsTotal: 500, reimbursements: 100 };
    t.mock.method(db.payslip, "findMany", async () => [slip]);
    t.mock.method(db.employee, "findFirst", async () => ({ id: "emp-1", salaryStructure: { baseSalary: 45000 } }));
    const [listed] = await payrollService.getMyPayslips("user-1", "org-1");
    assert.equal(listed.configuredBaseSalary, 40000);
    t.mock.method(db.payslip, "findFirst", async () => slip);
    db.payslip.update = async ({ data }) => ({ ...slip, ...data });
    for (const pay of [750, 0]) {
      const updated = await payrollService.updatePayslipOvertimeAmount("org-1", "slip", "admin", pay ? 2 : 0, pay, "Correct hours");
      assert.equal(updated.configuredBaseSalary, 40000);
      assert.equal(updated.baseSalary, 38666.67);
      assert.equal(updated.grossSalary, 39666.67 + pay);
      assert.equal(updated.netSalary, 39266.67 + pay);
    }
  });
});

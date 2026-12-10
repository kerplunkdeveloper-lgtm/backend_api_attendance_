const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

let query;
const history = [
  { year: 2026, month: 3, status: "DISBURSED", baseSalary: 1000, hra: 500, pfDeduction: 100, deductionsTotal: 100, netSalary: 1400, grossSalary: 1500 }, // previous financial year
  { year: 2026, month: 4, status: "DISBURSED", baseSalary: 1000, hra: 500, pfDeduction: 100, deductionsTotal: 100, netSalary: 1400, grossSalary: 1500 },
  { year: 2026, month: 5, status: "APPROVED", baseSalary: 1000, hra: 500, pfDeduction: 100, deductionsTotal: 100, netSalary: 1400, grossSalary: 1500 },
  { year: 2026, month: 7, status: "DISBURSED", baseSalary: 9999, hra: 9999, pfDeduction: 9999, deductionsTotal: 9999, netSalary: 9999, grossSalary: 9999 }, // later month
];
mockPrisma({ payslip: { findMany: async (args) => { query = args; return history; } } });
const payroll = require("../src/services/payroll.service");

describe("payslip year-to-date", () => {
  it("adds April to the current month of the financial year, excluding earlier and later months", async () => {
    const current = { employeeId: "emp-1", year: 2026, month: 6, baseSalary: 1000, hra: 500, pfDeduction: 100, deductionsTotal: 100, netSalary: 1400, grossSalary: 1500 };
    const earnings = [{ label: "Earned Basic (before deductions)", amount: 1000 }, { label: "House Rent Allowance (HRA)", amount: 500 }];
    const deductions = [{ label: "Provident Fund (PF)", amount: 100 }];

    const ytd = await payroll._computePayslipYtd("org-1", current, earnings, deductions, 1500);

    assert.deepEqual(query.where.year, { in: [2026, 2027] });
    assert.equal(ytd.financialYear, "2026-27");
    assert.equal(ytd.months, 3); // April, May, June
    assert.equal(earnings[0].ytd, 3000);
    assert.equal(earnings[1].ytd, 1500);
    assert.equal(deductions[0].ytd, 300);
    assert.deepEqual(ytd.totals, { grossSalary: 4500, totalDeductions: 300, netSalary: 4200 });
  });

  it("uses the January to March months of the next calendar year for the same financial year", async () => {
    const current = { employeeId: "emp-1", year: 2027, month: 2, baseSalary: 10, hra: 0, pfDeduction: 0, deductionsTotal: 0, netSalary: 10, grossSalary: 10 };
    const ytd = await payroll._computePayslipYtd("org-1", current, [{ label: "Earned Basic (before deductions)", amount: 10 }], [], 10);
    assert.equal(ytd.financialYear, "2026-27");
    assert.equal(ytd.months, 1 + 3); // current + Apr/May/Jul of 2026 (all earlier than Feb 2027)
  });

  it("falls back to the line amount for lines without a stored field", async () => {
    const current = { employeeId: "emp-1", year: 2026, month: 6, baseSalary: 0, deductionsTotal: 0, netSalary: 0, grossSalary: 0 };
    const deductions = [{ label: "Something custom", amount: 42 }];
    await payroll._computePayslipYtd("org-1", current, [], deductions, 0);
    assert.equal(deductions[0].ytd, 42);
  });
});

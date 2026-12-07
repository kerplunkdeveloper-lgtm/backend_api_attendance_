const { it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

const empty = { findMany: async () => [] };
let shift;
let attendance;

mockPrisma({
  employee: { findFirst: async () => ({
    id: "employee", dateOfJoining: null, shift,
    salaryStructure: { baseSalary: 30000, overtimeRate: 1.5 },
  }) },
  attendance: { findMany: async () => attendance },
  expenseClaim: empty,
  leaveRequest: empty, holiday: empty, companyLeave: empty, shootSettlement: empty,
  overtimeRequest: empty, permissionRequest: empty, overtimeAllocation: { findUnique: async () => null },
});
const payroll = require("../src/services/payroll.service");
const loans = require("../src/services/loan.service");

const day = (n) => new Date(Date.UTC(2026, 10, n));
const punch = (n, h, m) => new Date(Date.UTC(2026, 10, n, h, m));

const run = async (t, todayDate) => {
  t.mock.method(loans, "recoverForPayroll", async () => ({ total: 0, recoveries: [] }));
  const result = await payroll.calculateEmployeePayroll("org", "employee", 11, 2026, {
    policy: { payrollDayBasis: "FIXED_30", payrollCycleStartDay: 1, payrollCycleEndDay: 30 },
    todayDate, lateComingRules: [],
  });
  return Object.fromEntries(result.dailyPayroll.map((row) => [row.date, row]));
};

beforeEach(() => {
  shift = null;
  attendance = [
    // Mon 2 Nov: a complete day.
    { date: day(2), status: "PRESENT", checkIn: punch(2, 4, 30), checkOut: punch(2, 13, 0), workingMinutes: 480, lateMinutes: 0 },
    // Tue 3 Nov: punched in late and never punched out.
    { date: day(3), status: "LATE", checkIn: punch(3, 5, 30), checkOut: null, workingMinutes: 0, lateMinutes: 60 },
  ];
});

it("counts a past punch-in with no punch-out as an absence, not late plus a full short-hours day", async (t) => {
  const days = await run(t, new Date("2026-12-01"));

  assert.equal(days["2026-11-02"].status, "PRESENT");
  assert.equal(days["2026-11-03"].status, "ABSENT");
  assert.equal(days["2026-11-03"].note, "Punched in but did not punch out");
  assert.equal(days["2026-11-03"].lopDeduction, 1000);
  assert.equal(days["2026-11-03"].lateDeduction, 0);
  assert.equal(days["2026-11-03"].hoursShortfallDeduction, 0);
});

it("leaves today's open session alone because the day is still running", async (t) => {
  const days = await run(t, new Date("2026-11-03"));

  assert.equal(days["2026-11-03"].status, "LATE");
  assert.equal(days["2026-11-03"].lopDeduction, 0);
});

it("leaves flexible-punching shifts alone", async (t) => {
  shift = { flexiblePunching: true, startTime: "09:00", endTime: "18:00" };
  const days = await run(t, new Date("2026-12-01"));

  assert.notEqual(days["2026-11-03"].status, "ABSENT");
});

it("leaves overnight shifts alone", async (t) => {
  shift = { flexiblePunching: false, startTime: "22:00", endTime: "06:00" };
  const days = await run(t, new Date("2026-12-01"));

  assert.notEqual(days["2026-11-03"].status, "ABSENT");
});

const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeTiers, payFractionFor, policyForDate, rangesOverlap } = require("../src/utils/shortHoursPolicy");
const payroll = require("../src/services/payroll.service");

const HALF_DAY_RULE = [{ minMinutes: 240, payPercent: 50 }];

test("tiers: full shift always pays 100%, tiers apply below it, under the lowest tier pays 0", () => {
  assert.equal(payFractionFor(480, 480, HALF_DAY_RULE), 1);
  assert.equal(payFractionFor(600, 480, HALF_DAY_RULE), 1);
  assert.equal(payFractionFor(420, 480, HALF_DAY_RULE), 0.5); // 7h
  assert.equal(payFractionFor(360, 480, HALF_DAY_RULE), 0.5); // 6h
  assert.equal(payFractionFor(240, 480, HALF_DAY_RULE), 0.5); // exactly 4h
  assert.equal(payFractionFor(239, 480, HALF_DAY_RULE), 0);
  assert.equal(payFractionFor(0, 480, HALF_DAY_RULE), 0);
});

test("tiers: graded policy picks the highest tier reached", () => {
  const graded = normalizeTiers([{ minMinutes: 240, payPercent: 50 }, { minMinutes: 360, payPercent: 75 }]);
  assert.deepEqual(graded.map((t) => t.minMinutes), [360, 240]);
  assert.equal(payFractionFor(400, 480, graded), 0.75);
  assert.equal(payFractionFor(300, 480, graded), 0.5);
});

test("tiers: invalid input is rejected", () => {
  assert.throws(() => normalizeTiers([]), /at least one/i);
  assert.throws(() => normalizeTiers([{ minMinutes: 240, payPercent: 150 }]), /0% and 100%/);
  assert.throws(() => normalizeTiers([{ minMinutes: 2000, payPercent: 50 }]), /0 and 24/);
  assert.throws(() => normalizeTiers([{ minMinutes: 240, payPercent: 50 }, { minMinutes: 240, payPercent: 40 }]), /same hours/);
  assert.throws(() => normalizeTiers([{ minMinutes: 360, payPercent: 25 }, { minMinutes: 240, payPercent: 50 }]), /cannot pay less/);
});

test("effective dates: a policy applies only inside its range and when active", () => {
  const policies = [
    { id: "a", isActive: true, effectiveFrom: "2027-02-01", effectiveTo: "2027-02-28", tiers: HALF_DAY_RULE },
    { id: "b", isActive: true, effectiveFrom: "2027-03-01", effectiveTo: null, tiers: HALF_DAY_RULE },
    { id: "c", isActive: false, effectiveFrom: "2027-01-01", effectiveTo: null, tiers: HALF_DAY_RULE },
  ];
  assert.equal(policyForDate(policies, "2027-01-31"), null);
  assert.equal(policyForDate(policies, "2027-02-01").id, "a");
  assert.equal(policyForDate(policies, "2027-02-28").id, "a");
  assert.equal(policyForDate(policies, "2027-03-01").id, "b");
  assert.equal(policyForDate(policies, "2030-01-01").id, "b");
  assert.equal(rangesOverlap("2027-02-01", "2027-02-28", "2027-02-28", null), true);
  assert.equal(rangesOverlap("2027-02-01", "2027-02-27", "2027-02-28", null), false);
});

const day = (workingMinutes, extra = {}, policies = []) => payroll.buildDailyPayrollLedger({
  period: { start: new Date("2027-02-01T00:00:00.000Z"), end: new Date("2027-02-01T00:00:00.000Z") },
  asOf: new Date("2027-02-01T00:00:00.000Z"),
  workingDays: new Set([1]),
  holidayKeys: new Set(),
  attendanceByKey: new Map([["2027-02-01", { status: "SHORT_HOURS", workingMinutes, checkIn: new Date(), checkOut: new Date(), ...extra }]]),
  approvedOvertimeByKey: new Map(),
  unpaidLeaveKeys: new Set(),
  companyLeaveByKey: new Map(),
  todayKey: "2027-02-02",
  dailyRate: 1000,
  hourlyRate: 125,
  requiredProductiveMinutes: 480,
  overtimeMultiplier: 1.5,
  lateComingRules: [],
  maxLatesBeforeDeduction: 3,
  lateDeductionPercent: 0.25,
  shortHoursPolicies: policies,
})[0];

const policy = { id: "p1", name: "Half-day rule", isActive: true, effectiveFrom: "2027-02-01", effectiveTo: "2027-02-28", tiers: HALF_DAY_RULE };

test("payroll: 7 hours under the half-day rule earns 50%, not 7/8", () => {
  const row = day(420, {}, [policy]);
  assert.equal(row.shortHoursPayPercent, 50);
  assert.equal(row.hoursShortfallDeduction, 500);
  assert.equal(row.earnedSalary, 500);
  assert.equal(row.shortHoursPolicyName, "Half-day rule");
});

test("payroll: under 4 hours earns nothing; a full shift is untouched", () => {
  assert.equal(day(200, {}, [policy]).earnedSalary, 0);
  assert.equal(day(480, { status: "PRESENT" }, [policy]).earnedSalary, 1000);
});

test("payroll: without a policy, or outside its dates, hours are paid pro-rata as before", () => {
  assert.equal(day(420).earnedSalary, 875);
  assert.equal(day(420, {}, [{ ...policy, effectiveFrom: "2027-03-01", effectiveTo: null }]).earnedSalary, 875);
  assert.equal(day(420, {}, [{ ...policy, isActive: false }]).earnedSalary, 875);
});

test("payroll: approved permission minutes count as worked under a policy", () => {
  // 3h worked + 1h approved permission = 4h credited, so the half-day tier is reached.
  const row = payroll.buildDailyPayrollLedger({
    period: { start: new Date("2027-02-01T00:00:00.000Z"), end: new Date("2027-02-01T00:00:00.000Z") },
    asOf: new Date("2027-02-01T00:00:00.000Z"),
    workingDays: new Set([1]),
    holidayKeys: new Set(),
    attendanceByKey: new Map([["2027-02-01", { status: "SHORT_HOURS", workingMinutes: 180, checkIn: new Date(), checkOut: new Date() }]]),
    permissionMinutesByKey: new Map([["2027-02-01", 60]]),
    approvedOvertimeByKey: new Map(),
    unpaidLeaveKeys: new Set(),
    companyLeaveByKey: new Map(),
    todayKey: "2027-02-02",
    dailyRate: 1000,
    hourlyRate: 125,
    requiredProductiveMinutes: 480,
    overtimeMultiplier: 1.5,
    lateComingRules: [],
    shortHoursPolicies: [policy],
  })[0];
  assert.equal(row.shortHoursPayPercent, 50);
});

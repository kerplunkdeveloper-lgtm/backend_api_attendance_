const test = require("node:test");
const assert = require("node:assert/strict");
const payroll = require("../src/services/payroll.service");

const period = {
  start: new Date("2027-02-01T00:00:00.000Z"),
  end: new Date("2027-02-01T00:00:00.000Z"),
};

const ledger = (workingMinutes, status = "PRESENT") => payroll.buildDailyPayrollLedger({
  period,
  asOf: period.end,
  workingDays: new Set([1]),
  holidayKeys: new Set(),
  attendanceByKey: new Map([["2027-02-01", { status, workingMinutes }]]),
  approvedOvertimeByKey: new Map(),
  unpaidLeaveKeys: new Set(),
  companyLeaveByKey: new Map(),
  todayKey: "2027-02-02",
  dailyRate: 1000,
  hourlyRate: 125,
  requiredProductiveMinutes: 485,
  overtimeMultiplier: 1.5,
  lateComingRules: [],
  maxLatesBeforeDeduction: 3,
  lateDeductionPercent: 0.25,
});

test("deducts productive-hour shortfall proportionally to the shift target", () => {
  const row = ledger(425)[0];

  assert.equal(row.shortfallMinutes, 60);
  assert.equal(row.hoursShortfallDeduction, 123.71);
  assert.equal(row.earnedSalary, 876.29);
});

test("does not deduct short hours after the full productive target is met", () => {
  const row = ledger(485)[0];

  assert.equal(row.shortfallMinutes, 0);
  assert.equal(row.hoursShortfallDeduction, 0);
  assert.equal(row.earnedSalary, 1000);
});

test("keeps the existing half-day rule separate from short-hour deductions", () => {
  const row = ledger(240, "HALF_DAY")[0];

  assert.equal(row.hoursShortfallDeduction, 0);
  assert.equal(row.lopDeduction, 500);
  assert.equal(row.earnedSalary, 500);
});

test("supports pro-rata half-day salary calculation", () => {
  const row = payroll.buildDailyPayrollLedger({
    period,
    asOf: period.end,
    workingDays: new Set([1]),
    holidayKeys: new Set(),
    attendanceByKey: new Map([["2027-02-01", { status: "HALF_DAY", workingMinutes: 300 }]]),
    approvedOvertimeByKey: new Map(),
    unpaidLeaveKeys: new Set(),
    companyLeaveByKey: new Map(),
    todayKey: "2027-02-02",
    dailyRate: 1000,
    hourlyRate: 125,
    requiredProductiveMinutes: 480,
    overtimeMultiplier: 1.5,
    halfDaySalaryMode: "PRO_RATA_HOURS",
    lateComingRules: [],
    maxLatesBeforeDeduction: 3,
    lateDeductionPercent: 0.25,
  })[0];

  assert.equal(row.halfDayDeduction, 375);
  assert.equal(row.lopDeduction, 375);
  assert.equal(row.earnedSalary, 625);
});

test("does not double-charge pause minutes as both short hours and pause deduction", () => {
  const row = payroll.buildDailyPayrollLedger({
    period,
    asOf: period.end,
    workingDays: new Set([1]),
    holidayKeys: new Set(),
    attendanceByKey: new Map([[
      "2027-02-01",
      { status: "PRESENT", workingMinutes: 465, breakMinutes: 50, lunchMinutes: 0, breakDeductionEnabledSnapshot: true, lunchDeductionEnabledSnapshot: false, checkIn: "2027-02-01T09:00:00.000Z", checkOut: "2027-02-01T18:00:00.000Z" },
    ]]),
    approvedOvertimeByKey: new Map(),
    unpaidLeaveKeys: new Set(),
    companyLeaveByKey: new Map(),
    todayKey: "2027-02-02",
    dailyRate: 1000,
    hourlyRate: 125,
    pauseHourlyRate: 125,
    requiredProductiveMinutes: 480,
    allowedBreakMinutes: 30,
    allowedLunchMinutes: 60,
    pausePolicy: { breakDeductionEnabled: true, lunchDeductionEnabled: false, breakGraceMinutes: 5, lunchGraceMinutes: 0, breakDeductionMethod: "HOURLY_RATE", lunchDeductionMethod: "HOURLY_RATE" },
    overtimeMultiplier: 1.5,
    lateComingRules: [],
    maxLatesBeforeDeduction: 3,
    lateDeductionPercent: 0.25,
  })[0];

  assert.equal(row.shortfallMinutes, 0);
  assert.equal(row.hoursShortfallDeduction, 0);
  assert.equal(row.breakDeduction, 31.25);
});

test("does not apply today's pause setting to the previous month's last day", () => {
  const rows = payroll.buildDailyPayrollLedger({
    period: {
      start: new Date("2027-01-31T00:00:00.000Z"),
      end: new Date("2027-02-01T00:00:00.000Z"),
    },
    asOf: new Date("2027-02-01T23:59:59.000Z"),
    workingDays: new Set([0, 1]),
    holidayKeys: new Set(),
    attendanceByKey: new Map([
      ["2027-01-31", { status: "PRESENT", workingMinutes: 465, breakMinutes: 50, checkIn: "2027-01-31T09:00:00.000Z", checkOut: "2027-01-31T18:00:00.000Z" }],
      ["2027-02-01", { status: "PRESENT", workingMinutes: 465, breakMinutes: 50, breakDeductionEnabledSnapshot: true, lunchDeductionEnabledSnapshot: false, checkIn: "2027-02-01T09:00:00.000Z", checkOut: "2027-02-01T18:00:00.000Z" }],
    ]),
    approvedOvertimeByKey: new Map(),
    unpaidLeaveKeys: new Set(),
    companyLeaveByKey: new Map(),
    todayKey: "2027-02-02",
    dailyRate: 1000,
    hourlyRate: 125,
    pauseHourlyRate: 125,
    requiredProductiveMinutes: 480,
    allowedBreakMinutes: 30,
    allowedLunchMinutes: 60,
    pausePolicy: { breakDeductionEnabled: true, lunchDeductionEnabled: false, breakGraceMinutes: 5, lunchGraceMinutes: 0, breakDeductionMethod: "HOURLY_RATE", lunchDeductionMethod: "HOURLY_RATE" },
    overtimeMultiplier: 1.5,
    lateComingRules: [],
    maxLatesBeforeDeduction: 3,
    lateDeductionPercent: 0.25,
  });

  assert.equal(rows[0].breakDeduction, 0);
  assert.equal(rows[0].breakDeductionEnabled, false);
  assert.equal(rows[1].breakDeduction, 31.25);
  assert.equal(rows[1].breakDeductionEnabled, true);
});

test("approved one-hour permission removes the one-hour shortfall from a 10-to-6 day", () => {
  const row = payroll.buildDailyPayrollLedger({
    period,
    asOf: period.end,
    workingDays: new Set([1]),
    holidayKeys: new Set(),
    attendanceByKey: new Map([["2027-02-01", {
      status: "PRESENT",
      workingMinutes: 420,
      breakMinutes: 60,
      checkIn: "2027-02-01T10:00:00.000Z",
      checkOut: "2027-02-01T18:00:00.000Z",
    }]]),
    approvedOvertimeByKey: new Map(),
    permissionMinutesByKey: new Map([["2027-02-01", 60]]),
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
  })[0];

  assert.equal(row.workingMinutes, 420);
  assert.equal(row.approvedPermissionMinutes, 60);
  assert.equal(row.requiredProductiveMinutes, 420);
  assert.equal(row.shortfallMinutes, 0);
  assert.equal(row.hoursShortfallDeduction, 0);
  assert.equal(row.earnedSalary, 1000);
});

const halfDayRow = (attendance, extra = {}) => payroll.buildDailyPayrollLedger({
  period,
  asOf: period.end,
  workingDays: new Set([1]),
  holidayKeys: new Set(),
  attendanceByKey: new Map([["2027-02-01", { status: "HALF_DAY", ...attendance }]]),
  approvedOvertimeByKey: new Map(),
  unpaidLeaveKeys: new Set(),
  companyLeaveByKey: new Map(),
  todayKey: "2027-02-02",
  dailyRate: 1000,
  hourlyRate: 125,
  requiredProductiveMinutes: 480,
  overtimeMultiplier: 1.5,
  halfDayThresholdMinutes: 240,
  lateComingRules: [],
  maxLatesBeforeDeduction: 3,
  lateDeductionPercent: 0.25,
  ...extra,
})[0];

const punches = { checkIn: new Date("2027-02-01T04:00:00Z"), checkOut: new Date("2027-02-01T06:23:00Z") };

test("a punched half day below the half-day threshold pays only the hours worked", () => {
  // 2h23m = 143 minutes of an 8h shift: the flat 50% would overpay.
  const row = halfDayRow({ workingMinutes: 143, ...punches });

  assert.equal(row.halfDayDeduction, 702.08);
  assert.equal(row.lopDeduction, 702.08);
  assert.equal(row.earnedSalary, 297.92);
});

test("a punched half day at or above the threshold keeps the flat 50%", () => {
  const row = halfDayRow({ workingMinutes: 240, ...punches });

  assert.equal(row.halfDayDeduction, 500);
  assert.equal(row.earnedSalary, 500);
});

test("a half day recorded without punches keeps the flat 50%", () => {
  const row = halfDayRow({ workingMinutes: 0 });

  assert.equal(row.halfDayDeduction, 500);
  assert.equal(row.earnedSalary, 500);
});

const halfLeaveRow = ({ attendance, paid = false, todayKey = "2026-01-06" }) => payroll.buildDailyPayrollLedger({
  period: { start: new Date("2026-01-05T00:00:00Z"), end: new Date("2026-01-05T00:00:00Z") },
  asOf: new Date("2026-01-05T00:00:00Z"),
  workingDays: new Set([1]),
  holidayKeys: new Set(),
  attendanceByKey: new Map(attendance ? [["2026-01-05", attendance]] : []),
  approvedOvertimeByKey: new Map(),
  unpaidLeaveKeys: new Set(),
  halfDayLeaveByKey: new Map([["2026-01-05", paid]]),
  companyLeaveByKey: new Map(),
  todayKey,
  dailyRate: 1000,
  hourlyRate: 125,
  requiredProductiveMinutes: 480,
})[0];

const punched = (workingMinutes) => ({ status: "PRESENT", checkIn: new Date(), checkOut: new Date(), workingMinutes });

test("half-day leave: nothing is earned for the other half before a punch", () => {
  const row = halfLeaveRow({ todayKey: "2026-01-05" });
  assert.equal(row.earnedSalary, 0);
  assert.equal(row.lopDeduction, 500);
  assert.equal(halfLeaveRow({ todayKey: "2026-01-05", paid: true }).earnedSalary, 500);
});

test("half-day leave: the other half is earned by punching", () => {
  assert.equal(halfLeaveRow({ attendance: punched(240) }).earnedSalary, 500);
  assert.equal(halfLeaveRow({ attendance: punched(120) }).earnedSalary, 250);
  assert.equal(halfLeaveRow({ attendance: punched(240), paid: true }).earnedSalary, 1000);
});

test("half-day leave: a past day with no punch loses the other half", () => {
  assert.equal(halfLeaveRow({}).lopDeduction, 1000);
  assert.equal(halfLeaveRow({}).earnedSalary, 0);
  assert.equal(halfLeaveRow({ paid: true }).earnedSalary, 500);
});

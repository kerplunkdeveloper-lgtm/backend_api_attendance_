const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  normalizeCycleDay,
  normalizeDayBasis,
  getPayrollPeriod,
  resolveDayBasis,
  parseWorkingDays,
  classifyPayrollDays,
  computePermissionDeduction,
  normalizePermissionHours,
  toIsoKey,
} = require("../src/utils/payrollCycle");
const payrollService = require("../src/services/payroll.service");
const { buildDailyPayrollLedger } = payrollService;

describe("weekly-off overtime hours setting", () => {
  it("routes week-off work hours into overtime when enabled", () => {
    const result = payrollService.buildOvertimeTotals({
      regularOvertimeMinutes: 90,
      weeklyOffWorkMinutes: 240,
      countWeeklyOffAsOvertime: true,
    });
    assert.deepEqual(result, { overtimeMinutes: 330, overtimeHours: 5.5 });
  });

  it("leaves week-off work out of overtime when disabled", () => {
    const result = payrollService.buildOvertimeTotals({
      regularOvertimeMinutes: 90,
      weeklyOffWorkMinutes: 240,
      countWeeklyOffAsOvertime: false,
    });
    assert.deepEqual(result, { overtimeMinutes: 90, overtimeHours: 1.5 });
  });

  it("keeps the paid weekly off and holiday when the employee punches in but not out", () => {
    const day = new Date("2026-11-01T09:00:00Z"); // Sunday
    for (const [workingDays, holidays] of [[[1, 2, 3, 4, 5, 6], []], [[0, 1, 2, 3, 4, 5, 6], ["2026-11-01"]]]) {
      for (const checkOut of [null, new Date("2026-11-01T11:00:00Z")]) {
        const [row] = buildDailyPayrollLedger({
          period: { start: new Date("2026-11-01"), end: new Date("2026-11-01") },
          asOf: new Date("2026-12-01"),
          todayKey: "2026-12-01",
          workingDays: new Set(workingDays),
          holidayKeys: new Set(holidays),
          holidayByKey: new Map(),
          companyLeaveByKey: new Map(),
          permissionMinutesByKey: new Map(),
          approvedOvertimeByKey: new Map(),
          approvedDayOffWorkKeys: new Set(),
          attendanceByKey: new Map([["2026-11-01", { status: "PRESENT", checkIn: day, checkOut, workingMinutes: checkOut ? 120 : 0 }]]),
          unpaidLeaveKeys: new Set(),
          halfDayLeaveByKey: new Map(),
          dailyRate: 1000,
          hourlyRate: 125,
          requiredProductiveMinutes: 480,
          overtimeMultiplier: 1.5,
        });
        assert.equal(row.hoursShortfallDeduction, 0);
        assert.equal(row.earnedSalary, 1000);
      }
    }
  });

  it("counts and pays week-off hours only after checkout and approval", () => {
    const period = getPayrollPeriod(2, 2027, 1, 7);
    const ledgerFor = (checkOut, weeklyOffWorkCountsAsOvertime = false, approved = true) => buildDailyPayrollLedger({
      period,
      asOf: period.end,
      workingDays: new Set([1, 2, 3, 4, 5, 6]),
      holidayKeys: new Set(),
      attendanceByKey: new Map([[
        "2027-02-07",
        { status: "PRESENT", checkIn: new Date("2027-02-07T09:00:00Z"), checkOut, workingMinutes: 120 },
      ]]),
      approvedOvertimeByKey: new Map(),
      approvedDayOffWorkKeys: approved ? new Set(["2027-02-07"]) : new Set(),
      unpaidLeaveKeys: new Set(),
      companyLeaveByKey: new Map(),
      todayKey: "2027-02-07",
      dailyRate: 1000,
      hourlyRate: 125,
      requiredProductiveMinutes: 480,
      overtimeMultiplier: 1.5,
      weeklyOffWorkMultiplier: 2,
      weeklyOffWorkCountsAsOvertime,
    }).find((row) => row.date === "2027-02-07");

    const openPunch = ledgerFor(null);
    assert.equal(openPunch.weeklyOffWorkMinutes, 0);
    assert.equal(openPunch.weeklyOffWorkPay, 0);

    const closedButUnapproved = ledgerFor(new Date("2027-02-07T11:00:00Z"), false, false);
    assert.equal(closedButUnapproved.weeklyOffWorkMinutes, 0);
    assert.equal(closedButUnapproved.weeklyOffWorkPay, 0);

    const closedPunch = ledgerFor(new Date("2027-02-07T11:00:00Z"));
    assert.equal(closedPunch.weeklyOffWorkMinutes, 120);
    assert.equal(closedPunch.weeklyOffWorkPay, 500);

    const closedPunchAsOvertime = ledgerFor(new Date("2027-02-07T11:00:00Z"), true);
    assert.equal(closedPunchAsOvertime.weeklyOffWorkMinutes, 120); // Still present in the Week-off Work log.
    assert.equal(closedPunchAsOvertime.weeklyOffWorkPay, 0);
    assert.equal(closedPunchAsOvertime.overtimeMinutes, 120);
    assert.equal(closedPunchAsOvertime.overtimePay, 375);
  });
});

const range = (period) => [toIsoKey(period.start), toIsoKey(period.end), period.days];

describe("payroll period", () => {
  it("calendar month: 1 to 31 covers the whole month, including short Februaries", () => {
    assert.deepEqual(range(getPayrollPeriod(2, 2027, 1, 31)), ["2027-02-01", "2027-02-28", 28]);
    assert.deepEqual(range(getPayrollPeriod(2, 2028, 1, 31)), ["2028-02-01", "2028-02-29", 29]);
  });

  it("same-month cycle: 1 to 30 is the 1st through the 30th", () => {
    assert.deepEqual(range(getPayrollPeriod(6, 2026, 1, 30)), ["2026-06-01", "2026-06-30", 30]);
  });

  it("5 to 5 cycle runs from the 5th of the previous month to the 4th of the labelled month", () => {
    assert.deepEqual(range(getPayrollPeriod(1, 2027, 5, 5)), ["2026-12-05", "2027-01-04", 31]);
  });

  it("20 to 20 cycle: the labelled month is the month the cycle ends in", () => {
    assert.deepEqual(range(getPayrollPeriod(2, 2027, 20, 20)), ["2027-01-20", "2027-02-19", 31]);
  });

  it("21 to 20 cycle ending in March 2027 runs 21 Feb to 19 Mar, which is 27 days", () => {
    assert.deepEqual(range(getPayrollPeriod(3, 2027, 21, 20)), ["2027-02-21", "2027-03-19", 27]);
  });

  it("clamps day 31 to the end of short months when used as a start day", () => {
    assert.deepEqual(range(getPayrollPeriod(2, 2027, 1, 31)), ["2027-02-01", "2027-02-28", 28]);
    assert.deepEqual(range(getPayrollPeriod(3, 2027, 31, 30)), ["2027-02-28", "2027-03-29", 30]);
  });
});

describe("joining-date payroll eligibility", () => {
  it("excludes an employee who joined after the selected payroll period", () => {
    const period = getPayrollPeriod(11, 2026, 1, 31);
    assert.equal(payrollService.periodFromJoiningDate(period, "2026-12-05"), null);
  });

  it("starts a joining-month payroll at the employee's joining date", () => {
    const period = getPayrollPeriod(12, 2026, 1, 31);
    const effective = payrollService.periodFromJoiningDate(period, "2026-12-05");
    assert.equal(toIsoKey(effective.start), "2026-12-05");
    assert.equal(toIsoKey(effective.end), "2026-12-31");
    assert.equal(effective.days, 27);
  });

  it("includes legacy employees with no joining date", () => {
    const period = getPayrollPeriod(11, 2026, 1, 31);
    assert.equal(payrollService.periodFromJoiningDate(period, null), period);
  });
});

describe("day basis", () => {
  const period = getPayrollPeriod(2, 2027, 1, 31);

  it("uses the actual period length, a fixed 30, or the policy working days", () => {
    assert.equal(resolveDayBasis("ACTUAL_DAYS", period, 26), 28);
    assert.equal(resolveDayBasis("FIXED_30", period, 26), 30);
    assert.equal(resolveDayBasis("WORKING_DAYS", period, 24), 24);
    assert.equal(resolveDayBasis("WORKING_DAYS", period, undefined), 26);
  });

  it("validates cycle days and day basis", () => {
    assert.equal(normalizeCycleDay(undefined, 1), 1);
    assert.equal(normalizeCycleDay("20", 1), 20);
    assert.throws(() => normalizeCycleDay(0, 1), (e) => e.statusCode === 400);
    assert.throws(() => normalizeCycleDay(32, 1), (e) => e.statusCode === 400);
    assert.equal(normalizeDayBasis("fixed_30"), "FIXED_30");
    assert.equal(normalizeDayBasis(undefined), "ACTUAL_DAYS");
    assert.throws(() => normalizeDayBasis("MONTHLY"), (e) => e.statusCode === 400);
  });

  it("parses shift working days and falls back to Monday to Saturday", () => {
    assert.deepEqual([...parseWorkingDays("1,2,3,4,5")].sort(), [1, 2, 3, 4, 5]);
    assert.deepEqual([...parseWorkingDays(null)].sort(), [1, 2, 3, 4, 5, 6]);
  });
});

describe("day classification", () => {
  // 1 Feb 2027 is a Monday, so 7 Feb is a Sunday week-off for a Mon-Sat shift.
  const period = getPayrollPeriod(2, 2027, 1, 7);
  const workingDays = new Set([1, 2, 3, 4, 5, 6]);

  const classify = (overrides = {}) =>
    classifyPayrollDays({
      period,
      asOf: period.end,
      workingDays,
      holidayKeys: new Set(["2027-02-03"]),
      attendanceStatusByKey: new Map([
        ["2027-02-01", "PRESENT"],
        ["2027-02-04", "ON_LEAVE"],
        ["2027-02-05", "ON_LEAVE"],
        ["2027-02-06", "HALF_DAY"],
      ]),
      unpaidLeaveKeys: new Set(["2027-02-04"]),
      todayKey: "2027-02-07",
      ...overrides,
    });

  it("pays holidays and week-offs, counts loss-of-pay days, and halves half days", () => {
    const result = classify();
    assert.equal(result.presentDays, 1.5);
    assert.equal(result.halfDays, 1);
    assert.equal(result.paidLeaveDays, 1);
    assert.equal(result.unpaidLeaveDays, 2.5); // 2 Feb with no record, 4 Feb unpaid leave, half of 6 Feb
    assert.equal(result.holidayDays, 1);
    assert.equal(result.weekOffDays, 1);
  });

  it("does not count today as loss of pay while it has no record yet", () => {
    const result = classify({ todayKey: "2027-02-02" });
    assert.equal(result.unpaidLeaveDays, 1.5);
  });

  it("does not count days after the as-of date", () => {
    const result = classify({ asOf: new Date("2027-02-02T00:00:00Z"), todayKey: "2027-02-02" });
    assert.equal(result.unpaidLeaveDays, 0); // 1 Feb is present, 2 Feb is today with no record yet, later days are ignored
    assert.equal(result.presentDays, 1);
  });

  it("treats a stored WEEK_OFF status as neutral even on a working weekday", () => {
    const result = classify({
      attendanceStatusByKey: new Map([["2027-02-02", "WEEK_OFF"]]),
      todayKey: "2027-02-07",
    });
    assert.equal(result.weekOffDays, 2); // 2 Feb stored week-off, 7 Feb Sunday
    assert.equal(result.holidayDays, 1); // 3 Feb holiday
    assert.equal(result.unpaidLeaveDays, 4); // 1, 4, 5 and 6 Feb have no record and are not today
  });
});

describe("permissions", () => {
  it("is free within the monthly allowance", () => {
    assert.deepEqual(computePermissionDeduction({ approvedHours: 3, allowanceHours: 3, dailyRate: 1000 }), {
      excessHours: 0,
      deduction: 0,
    });
  });

  it("prices hours beyond the allowance at the hourly rate (daily rate / 8)", () => {
    assert.deepEqual(computePermissionDeduction({ approvedHours: 5, allowanceHours: 3, dailyRate: 1000 }), {
      excessHours: 2,
      deduction: 250,
    });
  });

  it("accepts quarter-hour steps and rejects anything else", () => {
    assert.equal(normalizePermissionHours(0.25), 0.25);
    assert.equal(normalizePermissionHours("1.5"), 1.5);
    assert.throws(() => normalizePermissionHours(0.3), (e) => e.statusCode === 400);
    assert.throws(() => normalizePermissionHours(0), (e) => e.statusCode === 400);
    assert.throws(() => normalizePermissionHours(9), (e) => e.statusCode === 400);
  });
});

describe("company-wide leave", () => {
  const period = getPayrollPeriod(2, 2027, 1, 7);
  const base = {
    period,
    asOf: period.end,
    workingDays: new Set([1, 2, 3, 4, 5, 6]),
    holidayKeys: new Set(),
    unpaidLeaveKeys: new Set(),
    todayKey: "2027-02-07",
  };
  const companyLeaveByKey = new Map([
    ["2027-02-02", { isPaid: false }],
    ["2027-02-03", { isPaid: false }],
    ["2027-02-04", { isPaid: true }],
  ]);

  it("charges unpaid company leave as loss of pay and pays paid company leave", () => {
    const result = classifyPayrollDays({
      ...base,
      attendanceStatusByKey: new Map(),
      companyLeaveByKey,
    });
    assert.equal(result.companyLeaveDays, 3);
    assert.equal(result.paidLeaveDays, 1); // 4 Feb paid company leave
    assert.equal(result.unpaidLeaveDays, 5); // 1, 2, 3, 5, 6 Feb with no record
  });

  it("an attendance record that exists wins over company leave", () => {
    const result = classifyPayrollDays({
      ...base,
      attendanceStatusByKey: new Map([["2027-02-02", "PRESENT"]]),
      companyLeaveByKey,
    });
    assert.equal(result.presentDays, 1);
    assert.equal(result.companyLeaveDays, 2); // 3 and 4 Feb only
    assert.equal(result.unpaidLeaveDays, 4); // 1, 3, 5, 6 Feb
  });

  it("keeps company leave separate when the calendar has a generic leave or holiday status", () => {
    const result = classifyPayrollDays({
      ...base,
      holidayKeys: new Set(["2027-02-03"]),
      attendanceStatusByKey: new Map([["2027-02-02", "ON_LEAVE"]]),
      companyLeaveByKey: new Map([
        ["2027-02-02", { isPaid: true }],
        ["2027-02-03", { isPaid: false }],
      ]),
    });
    assert.equal(result.companyLeaveDays, 2);
    assert.equal(result.paidLeaveDays, 1);
    assert.equal(result.unpaidLeaveDays, 5);
    assert.equal(result.holidayDays, 0);
  });

  it("keeps uploaded company leave separate even when it falls on a weekly off", () => {
    const result = classifyPayrollDays({
      ...base,
      attendanceStatusByKey: new Map(),
      companyLeaveByKey: new Map([["2027-02-07", { isPaid: true }]]),
    });
    assert.equal(result.companyLeaveDays, 1);
    assert.equal(result.weekOffDays, 0);
    assert.equal(result.paidLeaveDays, 1);
  });
});

describe("company leave map", () => {
  it("expands records to the days of the cycle and lets an unpaid record win on overlap", () => {
    const { buildCompanyLeaveMap } = require("../src/utils/payrollCycle");
    const period = getPayrollPeriod(2, 2027, 1, 7);
    const map = buildCompanyLeaveMap(
      [
        { startDate: new Date("2027-02-03T00:00:00Z"), endDate: new Date("2027-02-05T00:00:00Z"), isPaid: true },
        { startDate: new Date("2027-02-05T00:00:00Z"), endDate: new Date("2027-02-09T00:00:00Z"), isPaid: false },
        { startDate: new Date("2027-01-30T00:00:00Z"), endDate: new Date("2027-02-01T00:00:00Z"), isPaid: true },
      ],
      period,
    );
    assert.deepEqual([...map.keys()].sort(), ["2027-02-01", "2027-02-03", "2027-02-04", "2027-02-05", "2027-02-06", "2027-02-07"]);
    assert.equal(map.get("2027-02-01").isPaid, true);
    assert.equal(map.get("2027-02-04").isPaid, true);
    assert.equal(map.get("2027-02-05").isPaid, false);
    assert.equal(map.get("2027-02-06").isPaid, false);
  });
});

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

// 2020-11-02 is a Monday, so Sat 7 and Sun 8 are the weekly offs of a Mon-Fri shift.
let storedAttendance;
let joined;
let holidays;

mockPrisma({
  attendance: {
    // The history query (has `include`) and the "already recorded" lookup (has `select`).
    findMany: async (args) => (args.select ? storedAttendance.map((row) => ({ employeeId: row.employeeId, date: row.date })) : []),
    count: async () => 0,
  },
  organization: { findUnique: async () => ({ timezone: "UTC" }) },
  employee: { findMany: async () => ([{
    id: "employee-1",
    firstName: "Week",
    lastName: "Off",
    employeeCode: "EMP-1",
    designation: null,
    avatarUrl: null,
    avatarStorageKey: null,
    branchId: null,
    dateOfJoining: joined,
    department: null,
    user: { email: "weekoff@example.com", role: "EMPLOYEE", avatarUrl: null, avatarStorageKey: null },
    branch: null,
    shift: { id: "shift-1", name: "General", startTime: "09:00", endTime: "18:00", graceMinutes: 0, workingDays: "1,2,3,4,5" },
  }]) },
  leaveRequest: { findMany: async () => [] },
  holiday: { findMany: async () => holidays },
  companyLeave: { findMany: async () => [] },
});

const { getAttendanceHistory } = require("../src/services/attendance.service");

const query = (status) => ({
  userId: "u-1",
  organizationId: "org-1",
  role: "COMPANY_ADMIN",
  from: "2020-11-02",
  to: "2020-11-08",
  status,
});
const dayKeys = (result) => result.records.map((row) => new Date(row.date).toISOString().slice(0, 10)).sort();

describe("attendance log weekly-off rows", () => {
  beforeEach(() => {
    storedAttendance = [];
    joined = new Date("2019-01-01T00:00:00Z");
    holidays = [];
  });

  it("lists weekly-off days on the All tab even when the nightly marker wrote no row", async () => {
    // The UI sends no `status` for All.
    const result = await getAttendanceHistory(query(undefined));
    assert.deepEqual(dayKeys(result), ["2020-11-07", "2020-11-08"]);
    assert.ok(result.records.every((row) => row.status === "WEEK_OFF"));
    assert.equal(result.total, 2);
  });

  it("returns them for the Week off filter too", async () => {
    const result = await getAttendanceHistory(query("WEEK_OFF"));
    assert.deepEqual(dayKeys(result), ["2020-11-07", "2020-11-08"]);
  });

  it("does not duplicate a day that already has an attendance row", async () => {
    storedAttendance = [{ employeeId: "employee-1", date: new Date("2020-11-07T00:00:00Z") }];
    const result = await getAttendanceHistory(query("WEEK_OFF"));
    assert.deepEqual(dayKeys(result), ["2020-11-08"]);
  });

  it("skips days before the employee joined", async () => {
    joined = new Date("2020-11-08T00:00:00Z");
    const result = await getAttendanceHistory(query("WEEK_OFF"));
    assert.deepEqual(dayKeys(result), ["2020-11-08"]);
  });

  it("shows a holiday that lands on a weekly off as a holiday, not twice", async () => {
    holidays = [{ date: new Date("2020-11-07T00:00:00Z"), name: "Festival", branchId: null }];
    const result = await getAttendanceHistory(query(undefined));
    const byDay = Object.fromEntries(result.records.map((row) => [new Date(row.date).toISOString().slice(0, 10), row.status]));
    assert.equal(byDay["2020-11-07"], "HOLIDAY");
    assert.equal(byDay["2020-11-08"], "WEEK_OFF");
  });
});

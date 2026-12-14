const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma } = require("./helpers/mockPrisma");

const day = (value) => new Date(`${value}T00:00:00.000Z`);
let employee;
let queries;

mockPrisma({
  employee: { findFirst: async () => employee },
  holiday: {
    findMany: async (query) => {
      queries.holiday = query.where;
      return [
        { date: day("2026-12-25"), name: "Christmas", isOptional: false, branch: null },
        { date: day("2026-12-24"), name: "Christmas Eve", isOptional: true, branch: null },
      ];
    },
  },
  companyLeave: {
    findMany: async () => [{ startDate: day("2026-12-25"), endDate: day("2026-12-28"), title: "Year end", isPaid: true, branch: null }],
  },
  shiftOverride: { findMany: async () => [{ date: day("2026-12-20"), shift: { workingDays: "0,1,2,3,4,5" } }] },
  shift: { findFirst: async () => null },
  attendancePolicy: { findUnique: async () => ({ weeklyOffDays: "0" }) },
});

const { getDayOffCalendar, companyLeaveDateKeys } = require("../src/services/leave-calendar.service");
const db = require("../src/config/database");

beforeEach(() => {
  queries = {};
  employee = { id: "e1", branchId: "b1", shift: { workingDays: "1,2,3,4,5" } };
});

describe("day-off calendar", () => {
  it("marks week offs, holidays and company leave, company leave first", async () => {
    const days = await getDayOffCalendar("org-1", "u1", { from: "2026-12-19", to: "2026-12-27" });
    assert.deepEqual(days.map((d) => [d.date, d.kind]), [
      ["2026-12-19", "WEEK_OFF"],
      // 20 Dec is a Sunday this person was rostered to work, so it is not listed.
      ["2026-12-24", "OPTIONAL_HOLIDAY"],
      ["2026-12-25", "COMPANY_LEAVE"],
      ["2026-12-26", "COMPANY_LEAVE"],
      ["2026-12-27", "COMPANY_LEAVE"],
    ]);
    assert.deepEqual(queries.holiday.OR, [{ branchId: null }, { branchId: "b1" }]);
  });

  it("shows the whole company to an account without an employee profile", async () => {
    employee = null;
    const days = await getDayOffCalendar("org-1", "admin", { from: "2026-12-20", to: "2026-12-20" });
    assert.deepEqual(days.map((d) => d.kind), ["WEEK_OFF"]);
    assert.equal(queries.holiday.OR, undefined);
  });

  it("rejects bad or oversized ranges", async () => {
    await assert.rejects(getDayOffCalendar("org-1", "u1", { from: "2026-13-01", to: "2026-12-01" }), /YYYY-MM-DD/);
    await assert.rejects(getDayOffCalendar("org-1", "u1", { from: "2026-01-01", to: "2026-12-31" }), /at most 62 days/);
  });

  it("lists every company leave date so leave requests are not charged for them", async () => {
    const keys = await companyLeaveDateKeys(db, "org-1", "b1", day("2026-12-24"), day("2026-12-31"));
    assert.deepEqual([...keys], ["2026-12-25", "2026-12-26", "2026-12-27", "2026-12-28"]);
  });
});

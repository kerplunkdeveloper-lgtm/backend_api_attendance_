const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

let attendanceLookups;
let shiftForRequest;
let createdRequest;
let regularCheckOut;
let employeeFlexiblePunching;
mockPrisma({
  organization: { findUnique: async () => ({ timezone: "America/Los_Angeles" }) },
  employee: { findFirst: async () => ({ id: "emp-1", shift: shiftForRequest, flexiblePunching: employeeFlexiblePunching }) },
  attendance: {
    findFirst: async ({ where }) => {
      attendanceLookups.push(where);
      return { id: "att-1", employeeId: "emp-1", organizationId: "org-1", checkIn: new Date(), checkOut: regularCheckOut, overtimeMinutes: 120, shift: shiftForRequest };
    },
  },
  overtimeRequest: {
    findFirst: async () => null,
    create: async ({ data }) => { createdRequest = data; return { id: "ot-1", ...data }; },
  },
});

const overtime = require("../src/services/overtime.service");

describe("overtime request by date", () => {
  // The service rejects a planned window that has already ended in the organization's timezone, so the
  // outcome would otherwise depend on the hour the suite runs. Pin the clock to mid-morning in Los Angeles.
  beforeEach(() => {
    mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 15, 17, 0, 0) });
    attendanceLookups = []; shiftForRequest = null; createdRequest = null; regularCheckOut = new Date(); employeeFlexiblePunching = false;
  });
  afterEach(() => mock.timers.reset());

  it("keeps a date-only request on the selected calendar date", async () => {
    const result = await overtime.requestOvertime("org-1", "user-1", { date: "2026-10-31", hours: 1, reason: "Release support" });
    assert.equal(result.success, true);
    assert.equal(attendanceLookups[0].date.toISOString(), "2026-10-31T00:00:00.000Z");
  });

  it("creates a planned request from the shift eligible time and calculates only the requested window", async () => {
    shiftForRequest = { id: "shift-demo", startTime: "09:00", endTime: "18:00", overtimeStartTime: null };
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const date = `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;

    const result = await overtime.requestOvertime("org-1", "user-1", {
      date, startTime: "19:00", endTime: "20:00", reason: "Release support",
    });

    assert.equal(result.request.plannedStartTime, "19:00");
    assert.equal(result.request.plannedEndTime, "20:00");
    assert.equal(result.request.requestedMinutes, 60);
    assert.equal(result.request.status, "PENDING");
    assert.equal(createdRequest.employeeId, "emp-1");
  });

  it("does not accept the 6 PM to 7 PM buffer as OT", async () => {
    shiftForRequest = { id: "shift-demo", startTime: "09:00", endTime: "18:00", overtimeStartTime: null };
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const date = `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;

    await assert.rejects(
      overtime.requestOvertime("org-1", "user-1", { date, startTime: "18:30", endTime: "19:00", reason: "Buffer test" }),
      (error) => error.statusCode === 400 && /only be requested from 19:00/.test(error.message),
    );
    assert.equal(createdRequest, null);
  });

  it("allows a planned OT request before the regular shift punch-out", async () => {
    shiftForRequest = { id: "shift-demo", startTime: "09:00", endTime: "18:00", overtimeStartTime: null };
    regularCheckOut = null;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const date = `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;

    // Planned OT is approved first and started later, so no punch-out is needed at request time.
    const result = await overtime.requestOvertime("org-1", "user-1", { date, startTime: "19:00", endTime: "20:00", reason: "Post-shift work" });
    assert.equal(result.request.status, "PENDING");
    assert.equal(createdRequest.employeeId, "emp-1");
  });

  it("creates a pending punch-verified OT request linked to an active flexible shift", async () => {
    shiftForRequest = { id: "shift-flex", flexiblePunching: true };
    regularCheckOut = null;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const date = `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;

    const result = await overtime.requestOvertime("org-1", "user-1", {
      date, activeShiftRequest: true, endTime: "12:00", reason: "Release support",
    });

    assert.equal(result.request.status, "PENDING");
    assert.equal(result.request.requestedMinutes, 120);
    assert.match(result.request.reason, /^SHIFT_PUNCH_OT:Release support$/);
    assert.equal(createdRequest.attendanceId, "att-1");
  });

  it("uses the fixed shift's eligible start when the employee applies at punch-out time", async () => {
    mock.timers.setTime(Date.UTC(2026, 5, 16, 3, 0, 0)); // 8 PM in Los Angeles
    shiftForRequest = { id: "shift-day", startTime: "09:00", endTime: "18:00", overtimeStartTime: null };
    regularCheckOut = null;
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit",
    }).formatToParts(new Date());
    const date = `${parts.find((p) => p.type === "year").value}-${parts.find((p) => p.type === "month").value}-${parts.find((p) => p.type === "day").value}`;

    const result = await overtime.requestOvertime("org-1", "user-1", {
      date, activeShiftRequest: true, endTime: "20:00", reason: "Release support",
    });

    assert.equal(result.request.plannedStartTime, "19:00");
    assert.equal(result.request.requestedMinutes, 60);
  });
});

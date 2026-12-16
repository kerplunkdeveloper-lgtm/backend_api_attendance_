const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { calculatePunchVerifiedOtMinutes, resolvePunchVerifiedOtStart } = require("../src/utils/flexibleShiftOvertime");

describe("flexible-shift overtime punch verification", () => {
  it("caps verified minutes at the amount requested", () => {
    assert.equal(calculatePunchVerifiedOtMinutes({
      requestedMinutes: 60,
      requestedAt: "2026-06-15T10:00:00.000Z",
      checkOutAt: "2026-06-15T12:00:00.000Z",
    }), 60);
  });

  it("uses the full punch-out window without subtracting breaks", () => {
    assert.equal(calculatePunchVerifiedOtMinutes({
      requestedMinutes: 120,
      requestedAt: "2026-06-15T10:00:00.000Z",
      checkOutAt: "2026-06-15T11:30:00.000Z",
      events: [
        { type: "BREAK_START", timestamp: "2026-06-15T10:20:00.000Z" },
        { type: "BREAK_END", timestamp: "2026-06-15T10:35:00.000Z" },
      ],
    }), 90);
  });

  it("does not subtract a break that began before the request or an open break at punch-out", () => {
    assert.equal(calculatePunchVerifiedOtMinutes({
      requestedMinutes: 90,
      requestedAt: "2026-06-15T10:30:00.000Z",
      checkOutAt: "2026-06-15T11:30:00.000Z",
      events: [
        { type: "LUNCH_START", timestamp: "2026-06-15T10:00:00.000Z" },
        { type: "LUNCH_END", timestamp: "2026-06-15T10:45:00.000Z" },
        { type: "BREAK_START", timestamp: "2026-06-15T11:15:00.000Z" },
      ],
    }), 60);
  });

  it("handles an overnight request using the actual instants", () => {
    assert.equal(calculatePunchVerifiedOtMinutes({
      requestedMinutes: 90,
      requestedAt: "2026-06-15T23:30:00.000Z",
      checkOutAt: "2026-06-16T00:45:00.000Z",
    }), 75);
  });

  it("returns zero when punch-out is not after the request", () => {
    assert.equal(calculatePunchVerifiedOtMinutes({
      requestedMinutes: 45,
      requestedAt: "2026-06-15T11:00:00.000Z",
      checkOutAt: "2026-06-15T10:59:00.000Z",
    }), 0);
  });

  it("starts fixed-shift OT at the configured eligible time even when the request is submitted later", () => {
    const requestStart = resolvePunchVerifiedOtStart({
      isFlexibleShift: false,
      requestCreatedAt: "2026-06-16T03:00:00.000Z", // 8 PM in Los Angeles
      attendanceDate: "2026-06-15T00:00:00.000Z",
      plannedStartTime: "19:00",
      shift: { startTime: "09:00", endTime: "18:00" },
      timeZone: "America/Los_Angeles",
    });
    assert.equal(requestStart.toISOString(), "2026-06-16T02:00:00.000Z"); // 7 PM local
    assert.equal(calculatePunchVerifiedOtMinutes({
      requestedMinutes: 60,
      requestedAt: requestStart,
      checkOutAt: "2026-06-16T03:00:00.000Z",
    }), 60);
  });

  it("moves an overnight shift's eligible OT start to the following local date", () => {
    const requestStart = resolvePunchVerifiedOtStart({
      isFlexibleShift: false,
      requestCreatedAt: "2026-06-16T13:00:00.000Z",
      attendanceDate: "2026-06-15T00:00:00.000Z",
      plannedStartTime: "07:00",
      shift: { startTime: "22:00", endTime: "06:00" },
      timeZone: "America/Los_Angeles",
    });
    assert.equal(requestStart.toISOString(), "2026-06-16T14:00:00.000Z"); // 7 AM local on the next day
  });
});

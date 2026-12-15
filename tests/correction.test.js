const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

let createdData;
let orgTimezone = "UTC";
let reviewRecord = null;
let approvedAttendance = null;
let recordedOverrides = {};

const attendanceBeforeCorrection = () => ({
  id: "attendance-1",
  checkIn: new Date("2026-09-29T03:30:00.000Z"),
  checkOut: new Date("2026-09-29T12:30:00.000Z"),
  breakMinutes: 15,
  lunchMinutes: 30,
  workingMinutes: 495,
  lateMinutes: 0,
  earlyMinutes: 0,
  overtimeMinutes: 0,
  status: "PRESENT",
});

mockPrisma({
  organization: {
    findUnique: async () => ({ timezone: orgTimezone }),
  },
  employee: {
    findFirst: async () => ({ id: "emp-1" }),
  },
  payslip: {
    findFirst: async () => null,
  },
  attendancePolicy: {
    findUnique: async () => null,
  },
  shiftOverride: {
    findUnique: async () => null,
  },
  shift: {
    findFirst: async () => null,
  },
  attendance: {
    findFirst: async () => ({ ...attendanceBeforeCorrection(), ...recordedOverrides }),
  },
  attendanceCorrection: {
    findFirst: async ({ where }) => where.id ? reviewRecord : null,
    create: async ({ data }) => {
      createdData = data;
      return { id: "correction-1", ...data };
    },
    update: async ({ where, data }) => {
      reviewRecord = { ...reviewRecord, ...data };
      return { ...reviewRecord, id: where.id, attendance: approvedAttendance };
    },
  },
  auditLog: { create: async ({ data }) => ({ id: "audit-1", ...data }) },
  $transaction: async (callback) => callback({
    attendance: {
      upsert: async ({ update, create }) => {
        const changes = update || create;
        approvedAttendance = { ...attendanceBeforeCorrection(), ...Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)), id: "attendance-1" };
        return approvedAttendance;
      },
    },
    attendanceCorrection: {
      update: async ({ where, data }) => {
        reviewRecord = { ...reviewRecord, ...data };
        return { ...reviewRecord, id: where.id, employee: reviewRecord.employee, attendance: approvedAttendance };
      },
    },
  }),
});

stubSideEffects();
const correctionService = require("../src/services/correction.service");

describe("attendance correction", () => {
  it("stores complete requested punch timestamps", async () => {
    await correctionService.createCorrectionRequest("user-1", "org-1", {
      attendanceId: "attendance-1",
      date: "2026-09-29T00:00:00.000Z",
      requestedCheckIn: "2026-09-29T03:30:00.000Z",
      requestedCheckOut: "2026-09-29T12:30:00.000Z",
      reason: "  Biometric terminal was offline  ",
    });

    assert.equal(createdData.requestedCheckIn.toISOString(), "2026-09-29T03:30:00.000Z");
    assert.equal(createdData.requestedCheckOut.toISOString(), "2026-09-29T12:30:00.000Z");
    assert.equal(createdData.reason, "Biometric terminal was offline");
  });

  it("rejects bare HTML time values with a useful 400 error", async () => {
    await assert.rejects(
      () =>
        correctionService.createCorrectionRequest("user-1", "org-1", {
          date: "2026-09-29",
          requestedCheckIn: "09:30",
          reason: "Missed punch",
        }),
      (error) => {
        assert.equal(error.statusCode, 400);
        assert.match(error.message, /requestedCheckIn must be a complete ISO date-time/);
        return true;
      },
    );
  });
});

describe("attendance correction request rules", () => {
  const base = { reason: "Forgot to punch" };

  it("keeps the calendar day it was sent for, in any timezone", async () => {
    // A tenant behind UTC: converting 2026-09-29T00:00Z into its own zone would move the request to the 28th.
    orgTimezone = "America/New_York";
    await correctionService.createCorrectionRequest("user-1", "org-ny", {
      ...base,
      date: "2026-09-29T00:00:00.000Z",
      requestedCheckIn: "2026-09-29T13:30:00.000Z",
    });
    assert.equal(createdData.date.toISOString(), "2026-09-29T00:00:00.000Z");
  });

  it("needs a punch time or corrected break/lunch duration", async () => {
    await assert.rejects(
      () => correctionService.createCorrectionRequest("user-1", "org-1", { ...base, date: "2026-09-29" }),
      (e) => e.statusCode === 400 && /corrected punch time or break\/lunch duration/.test(e.message),
    );
  });

  it("stores a requested extra break duration for approval", async () => {
    await correctionService.createCorrectionRequest("user-1", "org-1", {
      ...base,
      date: "2026-09-29",
      attendanceId: "attendance-1",
      requestedBreakMinutes: 47,
    });
    assert.equal(createdData.requestedBreakMinutes, 47);
    assert.equal(createdData.requestedLunchMinutes, null);
    assert.equal(createdData.status, "PENDING");
  });

  it("requires an existing attendance record for break corrections", async () => {
    await assert.rejects(
      () => correctionService.createCorrectionRequest("user-1", "org-1", {
        ...base,
        date: "2026-09-29",
        requestedBreakMinutes: 47,
      }),
      (e) => e.statusCode === 400 && /linked to an existing attendance record/.test(e.message),
    );
  });

  it("rejects invalid corrected break durations", async () => {
    await assert.rejects(
      () => correctionService.createCorrectionRequest("user-1", "org-1", {
        ...base,
        date: "2026-09-29",
        requestedBreakMinutes: 12.5,
      }),
      (e) => e.statusCode === 400 && /whole number from 0 to 1440/.test(e.message),
    );
  });

  it("rejects a punch-out that is not after the punch-in", async () => {
    await assert.rejects(
      () =>
        correctionService.createCorrectionRequest("user-1", "org-1", {
          ...base,
          date: "2026-09-29",
          requestedCheckIn: "2026-09-29T12:00:00.000Z",
          requestedCheckOut: "2026-09-29T09:00:00.000Z",
        }),
      (e) => e.statusCode === 400 && /after punch-in/.test(e.message),
    );
  });

  it("rejects a date in the future", async () => {
    await assert.rejects(
      () =>
        correctionService.createCorrectionRequest("user-1", "org-1", {
          ...base,
          date: "2999-01-01",
          requestedCheckIn: "2999-01-01T09:00:00.000Z",
        }),
      (e) => e.statusCode === 400 && /today or an earlier date/.test(e.message),
    );
  });
});

describe("attendance pause correction approval", () => {
  it("applies the approved break total and recalculates productive minutes", async () => {
    approvedAttendance = null;
    reviewRecord = {
      id: "correction-break-1",
      organizationId: "org-1",
      employeeId: "emp-1",
      attendanceId: "attendance-1",
      date: new Date("2026-09-29T00:00:00.000Z"),
      requestedCheckIn: null,
      requestedCheckOut: null,
      requestedBreakMinutes: 45,
      requestedLunchMinutes: null,
      reason: "Extra break taken",
      status: "PENDING",
      employee: {
        id: "emp-1",
        userId: "employee-user",
        branchId: null,
        flexiblePunching: false,
        user: { role: "EMPLOYEE" },
        shift: {
          startTime: "09:00",
          endTime: "18:00",
          totalWorkingMinutes: 540,
          graceMinutes: 0,
          breakMinutes: 15,
          lunchMinutes: 30,
          breakIncluded: true,
          lunchIncluded: true,
          flexiblePunching: false,
        },
      },
    };

    const result = await correctionService.reviewRequest(
      "correction-break-1",
      "org-1",
      "admin-user",
      { status: "APPROVED" },
      "COMPANY_ADMIN",
    );

    assert.equal(result.status, "APPROVED");
    assert.equal(approvedAttendance.breakMinutes, 45);
    assert.equal(approvedAttendance.lunchMinutes, 30);
    assert.equal(approvedAttendance.workingMinutes, 465);
  });
});

describe("attendance pause correction safeguards", () => {
  const shift = { startTime: "09:00", endTime: "18:00", totalWorkingMinutes: 540, graceMinutes: 0, breakMinutes: 15, lunchMinutes: 30, breakIncluded: true, lunchIncluded: true, flexiblePunching: false };
  const employee = { id: "emp-1", userId: "employee-user", branchId: null, flexiblePunching: false, user: { role: "EMPLOYEE" }, shift };
  const approve = async (overrides, recorded = {}) => {
    recordedOverrides = recorded;
    approvedAttendance = null;
    reviewRecord = {
      id: "correction-2", organizationId: "org-1", employeeId: "emp-1", date: new Date("2026-09-29T00:00:00.000Z"),
      requestedCheckIn: null, requestedCheckOut: null, requestedBreakMinutes: null, requestedLunchMinutes: null,
      reason: "Fix", status: "PENDING", employee, ...overrides,
    };
    try {
      await correctionService.reviewRequest("correction-2", "org-1", "admin-user", { status: "APPROVED" }, "COMPANY_ADMIN");
      return approvedAttendance;
    } finally {
      recordedOverrides = {};
    }
  };

  it("keeps a half-day decision and recorded late minutes on a break-only change", async () => {
    const result = await approve({ requestedBreakMinutes: 45 }, { status: "HALF_DAY", lateMinutes: 25 });
    assert.equal(result.status, "HALF_DAY");
    assert.equal(result.lateMinutes, 25);
  });

  it("keeps rest-day work as overtime on a break-only change", async () => {
    const result = await approve({ requestedBreakMinutes: 45 }, { workingMinutes: 495, overtimeMinutes: 495 });
    assert.equal(result.overtimeMinutes, 465);
    assert.equal(result.status, "PRESENT");
  });

  it("does not leave an absent day absent after approving its punches", async () => {
    const result = await approve(
      { requestedCheckIn: new Date("2026-09-29T03:30:00.000Z"), employee: { ...employee, flexiblePunching: true } },
      { status: "ABSENT", checkIn: null, checkOut: null, workingMinutes: 0 },
    );
    assert.equal(result.status, "PRESENT");
  });

  it("refuses a break-only approval once the punches are gone", async () => {
    await assert.rejects(() => approve({ requestedBreakMinutes: 45 }, { checkOut: null }), (e) => e.statusCode === 409);
  });

  it("rejects pauses longer than the time at work", async () => {
    await assert.rejects(
      () => correctionService.createCorrectionRequest("user-1", "org-1", { date: "2026-09-29", reason: "Fix", attendanceId: "attendance-1", requestedBreakMinutes: 600 }),
      (e) => e.statusCode === 400 && /cannot be longer/.test(e.message),
    );
  });
});

const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

let request;
let attendanceWrites;
let auditWrites;

const tx = {
  attendance: { update: async (args) => { attendanceWrites.push(args); return {}; } },
  overtimeRequest: { update: async ({ data }) => ({ id: "ot-1", ...data }) },
  auditLog: { create: async (args) => { auditWrites.push(args); return {}; } },
};

mockPrisma({
  overtimeRequest: { findFirst: async () => request },
  notification: { create: async () => ({}) },
  $transaction: async (fn) => fn(tx),
});

const overtimeService = require("../src/services/overtime.service");

beforeEach(() => {
  attendanceWrites = [];
  auditWrites = [];
  request = {
    id: "ot-1",
    organizationId: "org-1",
    employeeId: "emp-1",
    attendanceId: "att-1",
    status: "PENDING",
    requestedMinutes: 90,
    attendance: { overtimeMinutes: 90 },
    employee: { userId: "u-emp", user: { role: "EMPLOYEE" } },
  };
});

describe("overtime approval", () => {
  it("cannot approve more minutes than were requested", async () => {
    await assert.rejects(
      overtimeService.reviewOvertimeRequest("org-1", "ot-1", "u-mgr", { status: "APPROVED", approvedMinutes: 600, reviewerRole: "MANAGER" }),
      (err) => err.statusCode === 400 && /at most 90/.test(err.message),
    );
    assert.equal(attendanceWrites.length, 0);
  });

  it("can approve fewer minutes than requested", async () => {
    await overtimeService.reviewOvertimeRequest("org-1", "ot-1", "u-mgr", { status: "APPROVED", approvedMinutes: 60, reviewerRole: "MANAGER" });
    assert.equal(attendanceWrites[0].data.overtimeMinutes, 60);
  });

  it("approves the full request by default", async () => {
    await overtimeService.reviewOvertimeRequest("org-1", "ot-1", "u-mgr", { status: "APPROVED", reviewerRole: "MANAGER" });
    assert.equal(attendanceWrites[0].data.overtimeMinutes, 90);
  });

  it("approves a planned OT window without changing the regular attendance punch or OT total", async () => {
    request.plannedStartTime = "19:00";
    const result = await overtimeService.reviewOvertimeRequest("org-1", "ot-1", "u-mgr", {
      status: "APPROVED", reviewerRole: "MANAGER",
    });
    assert.equal(result.request.status, "APPROVED");
    assert.equal(attendanceWrites.length, 0);
  });

  it("allows pre-approval of punch-verified OT without crediting payroll before punch-out", async () => {
    request.reason = "SHIFT_PUNCH_OT:Release support";
    request.requestedMinutes = 42;
    request.plannedStartTime = "11:00";
    request.plannedEndTime = "11:42";

    const result = await overtimeService.reviewOvertimeRequest("org-1", "ot-1", "u-mgr", { status: "APPROVED", reviewerRole: "MANAGER" });
    assert.equal(result.request.status, "APPROVED");
    assert.equal(result.request.approvedMinutes, 42);
    assert.equal(attendanceWrites.length, 0);
  });

  it("credits the punch-verified amount when HR approves after punch-out", async () => {
    request.reason = "SHIFT_PUNCH_OT:Release support";
    request.requestedMinutes = 42;
    request.plannedStartTime = "11:00";
    request.plannedEndTime = "11:42";
    request.attendance.checkOut = new Date();
    request.reviewNote = "Punch-out verified 42 minute(s). Awaiting HR approval.";
    await overtimeService.reviewOvertimeRequest("org-1", "ot-1", "u-mgr", { status: "APPROVED", reviewerRole: "MANAGER" });
    assert.equal(attendanceWrites[0].data.overtimeMinutes, 42);
  });

  it("corrects approved minutes and records the before and after values", async () => {
    request.status = "APPROVED";
    request.approvedMinutes = 75;

    const result = await overtimeService.correctApprovedOvertimeRequest(
      "org-1",
      "ot-1",
      "u-mgr",
      { approvedMinutes: 60, reviewNote: "Corrected time entry", reviewerRole: "MANAGER" },
    );

    assert.equal(attendanceWrites[0].data.overtimeMinutes, 60);
    assert.equal(result.request.approvedMinutes, 60);
    assert.deepEqual(JSON.parse(auditWrites[0].data.details), {
      previousApprovedMinutes: 75,
      correctedApprovedMinutes: 60,
      reason: "Corrected time entry",
    });
  });

  it("requires an approved request before correction", async () => {
    await assert.rejects(
      overtimeService.correctApprovedOvertimeRequest(
        "org-1",
        "ot-1",
        "u-mgr",
        { approvedMinutes: 60, reviewNote: "Correction", reviewerRole: "MANAGER" },
      ),
      (err) => err.statusCode === 400 && /Only approved/.test(err.message),
    );
    assert.equal(attendanceWrites.length, 0);
    assert.equal(auditWrites.length, 0);
  });

  it("does not allow correction above the original request", async () => {
    request.status = "APPROVED";
    request.approvedMinutes = 75;
    await assert.rejects(
      overtimeService.correctApprovedOvertimeRequest(
        "org-1",
        "ot-1",
        "u-mgr",
        { approvedMinutes: 100, reviewNote: "Correction", reviewerRole: "MANAGER" },
      ),
      (err) => err.statusCode === 400 && /amount requested/.test(err.message),
    );
    assert.equal(attendanceWrites.length, 0);
    assert.equal(auditWrites.length, 0);
  });
});

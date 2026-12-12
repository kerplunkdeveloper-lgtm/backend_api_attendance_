const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { mockPrisma, stubSideEffects } = require("./helpers/mockPrisma");

stubSideEffects();

let requestLookups;
let write;
let requestToClose = null;
let approvedSessionAvailable = true;
mockPrisma({
  organization: { findUnique: async () => ({ timezone: "Asia/Kolkata" }) },
  employee: { findFirst: async () => ({ id: "employee-demo" }) },
  attendance: {
    findFirst: async () => ({
      id: "attendance-demo", employeeId: "employee-demo", organizationId: "org-demo",
      date: new Date("2026-12-06T00:00:00.000Z"), checkIn: new Date("2026-12-06T03:30:00.000Z"),
      checkOut: new Date("2026-12-06T12:30:00.000Z"),
    }),
  },
  overtimeRequest: {
    findFirst: async ({ where }) => {
      requestLookups.push(where);
      if (requestToClose) return requestToClose;
      if (where.otCheckIn?.not === null) return null;
      if (!approvedSessionAvailable) return null;
      return {
        id: "ot-demo", status: "APPROVED", plannedStartTime: "19:00", plannedEndTime: "20:00",
        requestedMinutes: 60, approvedMinutes: 60,
      };
    },
    update: async ({ where, data }) => { write = { where, data }; return { id: where.id, ...data }; },
  },
});

const overtime = require("../src/services/overtime.service");
const NativeDate = global.Date;
const freezeAt = (iso) => {
  const instant = new NativeDate(iso);
  global.Date = class extends NativeDate {
    constructor(...args) { super(...(args.length ? args : [instant])); }
    static now() { return instant.getTime(); }
  };
};

beforeEach(() => { requestLookups = []; write = null; requestToClose = null; approvedSessionAvailable = true; });
afterEach(() => { global.Date = NativeDate; });

describe("approved OT session start gate", () => {
  it("starts at 7 PM IST only after approval and records a separate OT punch-in", async () => {
    freezeAt("2026-12-06T13:30:00.000Z"); // 7:00 PM Asia/Kolkata
    const result = await overtime.startOvertimeSession("org-demo", "user-demo");
    assert.equal(result.success, true);
    assert.equal(write.where.id, "ot-demo");
    assert.equal(write.data.otCheckIn.toISOString(), "2026-12-06T13:30:00.000Z");
    assert.equal(requestLookups.length, 2);
  });

  it("does not start the OT session during the 6–7 PM buffer", async () => {
    freezeAt("2026-12-06T13:29:00.000Z"); // 6:59 PM Asia/Kolkata
    await assert.rejects(
      overtime.startOvertimeSession("org-demo", "user-demo"),
      (error) => error.statusCode === 400 && /start from 19:00/.test(error.message),
    );
    assert.equal(write, null);
  });

  it("does not start an OT session while the request is still pending approval", async () => {
    approvedSessionAvailable = false;
    freezeAt("2026-12-06T13:30:00.000Z");
    await assert.rejects(
      overtime.startOvertimeSession("org-demo", "user-demo"),
      (error) => error.statusCode === 403 && /approval is required/.test(error.message),
    );
    assert.equal(write, null);
  });

  it("records the real OT punch-out but caps payable minutes at the approved request", async () => {
    requestToClose = {
      id: "ot-demo", status: "APPROVED", requestedMinutes: 60, approvedMinutes: 60,
      otCheckIn: new NativeDate("2026-12-06T13:30:00.000Z"), otCheckOut: null,
    };
    freezeAt("2026-12-06T15:00:00.000Z"); // 8:30 PM IST, 90 minutes worked

    const result = await overtime.endOvertimeSession("org-demo", "user-demo", "ot-demo");

    assert.equal(write.data.requestedMinutes, 90);
    assert.equal(write.data.approvedMinutes, 60);
    assert.equal(write.data.otCheckOut.toISOString(), "2026-12-06T15:00:00.000Z");
    assert.equal(result.request.approvedMinutes, 60);
  });

  it("keeps an explicit zero-minute approval at zero when the employee punches out", async () => {
    requestToClose = {
      id: "ot-demo", status: "APPROVED", requestedMinutes: 60, approvedMinutes: 0,
      otCheckIn: new NativeDate("2026-12-06T13:30:00.000Z"), otCheckOut: null,
    };
    freezeAt("2026-12-06T14:00:00.000Z");

    await overtime.endOvertimeSession("org-demo", "user-demo", "ot-demo");

    assert.equal(write.data.requestedMinutes, 30);
    assert.equal(write.data.approvedMinutes, 0);
  });
});

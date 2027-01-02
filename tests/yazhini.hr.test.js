const test = require("node:test");
const assert = require("node:assert/strict");
const hr = require("../src/services/yazhini-hr.service");
const yazhini = require("../src/services/yazhini.service");

const config = {
  enabled: true,
  inputMode: "clocked-app",
  hashSecret: "synthetic-otp-pepper",
  apiKey: "synthetic-key",
  apiToken: "synthetic-token",
  accountSid: "synthetic-account",
  region: "in",
  senderId: "CLCKED",
  dltEntityId: "synthetic-entity",
  dltTemplateId: "synthetic-template",
};
const user = { id: "employee-user", organizationId: "org-a", role: "EMPLOYEE" };

function fixture() {
  const state = {
    id: "call-a", organizationId: "org-a", employeeId: "employee-a", purpose: "EMPLOYEE_SUPPORT",
    status: "IN_PROGRESS", providerCallSid: "CA-synthetic", identityOtpHash: null,
    identityOtpExpiresAt: null, identityOtpSentAt: null, identityOtpSendCount: 0,
    identityOtpAttempts: 0, identityVerifiedAt: null, identityVerifiedUntil: null,
    employee: { id: "employee-a", userId: "employee-user", phone: "+15550001001", firstName: "Synthetic", lastName: "Worker", shift: { id: "shift-a", name: "Day", startTime: "09:00", endTime: "18:00", breakMinutes: 60, workingDays: [1, 2, 3, 4, 5] } },
  };
  const db = {
    employee: { findFirst: async () => ({ id: "employee-a" }) },
    yazhiniCall: {
      findFirst: async ({ where } = {}) => {
        if (where?.employee?.userId && where.employee.userId !== state.employee.userId) return null;
        if (where?.identityVerifiedUntil?.gt && (!state.identityVerifiedUntil || state.identityVerifiedUntil <= where.identityVerifiedUntil.gt)) return null;
        return state;
      },
      findMany: async () => [],
      updateMany: async ({ where, data }) => {
        if (where.identityOtpHash && state.identityOtpHash !== where.identityOtpHash) return { count: 0 };
        for (const [key, value] of Object.entries(data)) state[key] = value && typeof value === "object" && "increment" in value ? state[key] + value.increment : value;
        return { count: 1 };
      },
    },
  };
  return { state, db };
}

test("Exotel SMS OTP request is transactional, account-scoped and DLT-ready", () => {
  const request = hr.buildOtpRequest(config, "+919876543210", "123456");
  assert.equal(request.url, "https://api.in.exotel.com/v1/Accounts/synthetic-account/Sms/send");
  assert.match(request.headers.Authorization, /^Basic /);
  const body = new URLSearchParams(request.body);
  assert.equal(body.get("To"), "+919876543210");
  assert.equal(body.get("From"), "CLCKED");
  assert.equal(body.get("SmsType"), "transactional");
  assert.equal(body.get("DltEntityId"), "synthetic-entity");
  assert.equal(body.get("DltTemplateId"), "synthetic-template");
  assert.match(body.get("Body"), /123456/);
  assert.equal(hr.otpDeliveryReady({ ...config, enabled: false }), false);
  assert.equal(hr.otpDeliveryReady({ ...config, inputMode: "voice-agent" }), false);
});

test("registered employee requests OTP in Clocked; plaintext is not returned or stored", async () => {
  const { state, db } = fixture();
  let delivered;
  const result = await hr.requestOtp(user, "call-a", {
    db,
    config,
    now: new Date("2026-12-29T00:00:00Z"),
    sendOtp: async (phone, code) => { delivered = { phone, code }; },
  });
  assert.equal(delivered.phone, "+15550001001");
  assert.match(delivered.code, /^\d{6}$/);
  assert.equal(result.sent, true);
  assert.equal(result.destination, "ending 1001");
  assert.equal(JSON.stringify(result).includes(delivered.code), false);
  assert.notEqual(state.identityOtpHash, delivered.code);
  assert.equal(state.identityOtpSendCount, 1);
  assert.equal(state.identityOtpAttempts, 0);
});

test("OTP expires, permits at most five guesses and cannot be replayed", async () => {
  const { state, db } = fixture();
  let code;
  const clock = new Date("2026-12-29T00:00:00Z");
  await hr.requestOtp(user, "call-a", { db, config, now: clock, sendOtp: async (_phone, value) => { code = value; } });
  await assert.rejects(() => hr.verifyOtp(user, "call-a", "000000", { db, config, now: clock }), { code: "INVALID_OTP" });
  assert.equal(state.identityOtpAttempts, 1);
  const verified = await hr.verifyOtp(user, "call-a", code, { db, config, now: clock });
  assert.equal(verified.verified, true);
  assert.equal(state.identityOtpHash, null);
  assert.equal(state.identityOtpConsumedAt.toISOString(), clock.toISOString());
  assert.ok(state.identityVerifiedUntil > clock);
});

test("OTP attempts are capped and an expired code is rejected", async () => {
  const { state, db } = fixture();
  const clock = new Date("2026-12-29T00:00:00Z");
  let issued;
  await hr.requestOtp(user, "call-a", { db, config, now: clock, sendOtp: async (_phone, code) => { issued = code; } });
  const wrong = issued === "999999" ? "000000" : "999999";
  for (let attempt = 0; attempt < 5; attempt++) {
    await assert.rejects(() => hr.verifyOtp(user, "call-a", wrong, { db, config, now: clock }), { code: "INVALID_OTP" });
  }
  assert.equal(state.identityOtpAttempts, 5);
  assert.equal(state.identityOtpHash, null);

  const another = fixture();
  await hr.requestOtp(user, "call-a", { db: another.db, config, now: clock, sendOtp: async () => undefined });
  await assert.rejects(() => hr.verifyOtp(user, "call-a", "123456", { db: another.db, config, now: new Date(clock.getTime() + 6 * 60 * 1000) }), { statusCode: 410, code: "YAZHINI_OTP_EXPIRED" });
});

test("OTP request enforces authenticated employee ownership, cross-call rate limits and delivery gating", async () => {
  const { db } = fixture();
  await assert.rejects(() => hr.requestOtp({ ...user, id: "someone-else" }, "call-a", { db, config, sendOtp: async () => assert.fail("must not send") }), { statusCode: 404 });
  const limitedDb = { ...db, yazhiniCall: { ...db.yazhiniCall, findMany: async () => [{ id: "1" }, { id: "2" }, { id: "3" }] } };
  await assert.rejects(() => hr.requestOtp(user, "call-a", { db: limitedDb, config, sendOtp: async () => assert.fail("must not send") }), { statusCode: 429 });
  await assert.rejects(() => hr.requestOtp(user, "call-a", { db, config: { ...config, enabled: false }, sendOtp: async () => assert.fail("must not send") }), { code: "YAZHINI_OTP_NOT_CONFIGURED" });
});

test("tool data is tenant-bound to the verified call and uses existing HRMS services", async () => {
  const { state } = fixture();
  const calls = [];
  const services = {
    attendance: { getMyAttendance: async (...args) => { calls.push(["attendance", ...args]); return { records: [{ date: "2026-12-28", status: "PRESENT", checkIn: "09:00", checkOut: "18:00", overtimeMinutes: 0, checkInLatitude: 1 }], total: 1 }; } },
    leave: { getLeaveBalances: async (...args) => { calls.push(["leave_balance", ...args]); return [{ leaveType: { name: "Annual" }, year: 2026, allocatedDays: 12, usedDays: 2, pendingDays: 1, remainingDays: 9 }]; }, getMyLeaveRequests: async (...args) => { calls.push(["leave_status", ...args]); return [{ status: "PENDING", leaveType: { name: "Annual" }, totalDays: 2 }]; } },
    permission: { listMine: async (...args) => { calls.push(["permission", ...args]); return { requests: [{ status: "APPROVED", hours: 1 }] }; } },
    overtime: { getMyOvertimeRequests: async (...args) => { calls.push(["overtime", ...args]); return [{ status: "PENDING", requestedMinutes: 60 }]; } },
    payroll: { getMyPayslips: async (...args) => { calls.push(["payroll", ...args]); return [{ month: 11, year: 2026, status: "DISBURSED", netSalary: 50000, baseSalary: 60000 }]; } },
  };
  const call = { ...state, employee: state.employee };
  const attendance = await hr.getToolData(call, "attendance", { services });
  const leaveBalance = await hr.getToolData(call, "leave_balance", { services });
  const leaveStatus = await hr.getToolData(call, "leave_status", { services });
  const permission = await hr.getToolData(call, "permission", { services });
  const overtime = await hr.getToolData(call, "overtime", { services });
  const payroll = await hr.getToolData(call, "payroll", { services });
  const shift = await hr.getToolData(call, "shift_details", { services });
  assert.equal(attendance.records[0].checkInLatitude, undefined);
  assert.equal(leaveBalance[0].remainingDays, 9);
  assert.equal(leaveStatus[0].status, "PENDING");
  assert.equal(permission[0].hours, 1);
  assert.equal(overtime[0].requestedMinutes, 60);
  assert.deepEqual(payroll, [{ month: 11, year: 2026, status: "DISBURSED", netSalary: 50000, currency: "INR" }]);
  assert.equal(shift.name, "Day");
  assert.equal(calls.every(([action, first, second]) => action === "permission" ? first === "org-a" && second === "employee-user" : first === "employee-user" && second === "org-a"), true);
});

test("voice tool tickets reuse the existing support service and only return a safe receipt", async () => {
  const { state } = fixture();
  let input;
  const result = await hr.createSupportTicket(state, { subject: "Leave question", description: "Please contact me about a leave question." }, {
    supportService: { create: async (...args) => { input = args; return { reference: "SUP-SYNTHETIC", subject: "Leave question", status: "OPEN", requester: { email: "private@example.test" }, messages: [{ body: "private" }] }; } },
  });
  assert.equal(input[0], "org-a");
  assert.equal(input[1].id, "employee-user");
  assert.equal(input[1].role, "EMPLOYEE");
  assert.equal(input[2].supportTeam, "HR");
  assert.deepEqual(result, { reference: "SUP-SYNTHETIC", subject: "Leave question", status: "OPEN" });
});

test("HR escalation creates a high priority HR ticket through the same support service", async () => {
  const { state } = fixture();
  let input;
  await hr.escalateToHr(state, { description: "Please have HR contact me." }, {
    supportService: { create: async (...args) => { input = args; return { reference: "SUP-ESCALATION", subject: args[2].subject, status: "OPEN" }; } },
  });
  assert.equal(input[2].priority, "URGENT");
  assert.equal(input[2].supportTeam, "HR");
  assert.equal(input[2].category, "EMPLOYEE");
});

test("verified tool access rejects expired or unmatched call context", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "synthetic-tool-secret";
  const { db } = fixture();
  await assert.rejects(() => hr.getVerifiedCall("call-a", "wrong", db), { statusCode: 401 });
  await assert.rejects(() => hr.getVerifiedCall("call-a", "synthetic-tool-secret", db), { statusCode: 403, code: "YAZHINI_IDENTITY_REQUIRED" });
});

test("per-call Session Start tool token authenticates identity status without a configured static header value", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "synthetic-tool-secret";
  const token = yazhini.createToolToken("call-a");
  const db = { yazhiniCall: { findFirst: async () => ({ identityVerifiedUntil: new Date(Date.now() + 60000) }) } };
  assert.deepEqual(await hr.getIdentityStatus("call-a", { token }, db), { verified: true, action: "continue" });
  await assert.rejects(() => hr.getIdentityStatus("different-call", { token }, db), { statusCode: 401, code: "INVALID_TOOL_CREDENTIALS" });
});

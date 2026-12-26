const test = require("node:test");
const assert = require("node:assert/strict");
const yazhini = require("../src/services/yazhini.service");

const configKeys = ["EXOTEL_API_KEY", "EXOTEL_API_TOKEN", "EXOTEL_ACCOUNT_SID", "EXOTEL_REGION", "EXOTEL_CALLER_ID", "YAZHINI_EXOTEL_MODE", "YAZHINI_AGENT_STREAM_URL", "YAZHINI_EXOTEL_FLOW_URL", "YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED", "YAZHINI_EXOTEL_STATUS_CALLBACK_URL", "YAZHINI_EXOTEL_CALLBACK_TOKEN", "YAZHINI_LIVE_CALLS_ENABLED", "YAZHINI_TOOL_SHARED_SECRET"];
const original = Object.fromEntries(configKeys.map((key) => [key, process.env[key]]));
test.after(() => { for (const [key, value] of Object.entries(original)) value === undefined ? delete process.env[key] : process.env[key] = value; yazhini.resetProviderForTests(); });

const tenantUser = { id: "hr-a", organizationId: "org-a", role: "HR" };
function configure(on = "true") {
  process.env.EXOTEL_API_KEY = "mock-only";
  process.env.EXOTEL_API_TOKEN = "mock-token";
  process.env.EXOTEL_ACCOUNT_SID = "synthetic-account";
  process.env.EXOTEL_REGION = "in";
  process.env.EXOTEL_CALLER_ID = "synthetic-exophone";
  process.env.YAZHINI_EXOTEL_MODE = "agentstream";
  process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED = "true";
  process.env.YAZHINI_AGENT_STREAM_URL = "wss://synthetic.invalid/agentstream";
  process.env.YAZHINI_LIVE_CALLS_ENABLED = on;
}

test("reports config state without exposing secrets and keeps outbound disabled by default", () => {
  configure("false");
  const status = yazhini.getStatus();
  assert.equal(status.canInitiate, false);
  assert.equal(status.provider, "Exotel");
  assert.equal(status.recurringCallsEnabled, false);
  assert.equal(JSON.stringify(status).includes("mock-only"), false);
});

test("requires HR authorization and a per-call consent acknowledgement", async () => {
  configure();
  await assert.rejects(() => yazhini.initiateCall({ ...tenantUser, role: "EMPLOYEE" }, {}), { statusCode: 403 });
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { purpose: "MISSING_PUNCH", employeeConsentAcknowledged: false }), { statusCode: 400 });
});

test("rejects live call when disabled before reading or transmitting employee data", async () => {
  configure("false");
  let dbReads = 0;
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { purpose: "MISSING_PUNCH", employeeId: "employee-a", employeeConsentAcknowledged: true }, { db: { employee: { findFirst: async () => { dbReads += 1; } } } }), { code: "YAZHINI_LIVE_CALLS_DISABLED" });
  assert.equal(dbReads, 0);
});

test("initiates one synthetic call through the mocked provider and scopes employee lookup to the tenant", async () => {
  configure();
  const calls = [];
  const db = {
      employee: { findFirst: async (query) => { assert.equal(query.where.organizationId, "org-a"); return { id: "employee-a", firstName: "Synthetic", lastName: "Employee", phone: "+15550001000", shift: { startTime: "09:00" } }; } },
    organization: { findFirst: async () => ({ name: "Synthetic Workspace" }) },
    yazhiniCall: { create: async ({ data }) => { assert.equal(data.employeeConsentAckBy, "hr-a"); return { id: "call-a", ...data }; }, update: async ({ data }) => ({ id: "call-a", ...data }) },
  };
  const result = await yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true }, { db, provider: { outboundCall: async (body) => { calls.push(body); return { Call: { Sid: "CA-a", Status: "in-progress" } }; } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, "+15550001000");
  assert.equal(calls[0].callId, "call-a");
  assert.equal(result.status, "IN_PROGRESS");
});

test("rejects an employee from another tenant without invoking the provider", async () => {
  configure();
  let providerCalls = 0;
  const db = {
    employee: { findFirst: async ({ where }) => { assert.equal(where.organizationId, "org-a"); return null; } },
    organization: { findFirst: async () => ({ name: "Synthetic Workspace" }) },
    yazhiniCall: { create: async () => assert.fail("must not create call"), update: async () => assert.fail("must not update call") },
  };
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { employeeId: "employee-in-org-b", purpose: "LEAVE_STATUS", employeeConsentAcknowledged: true }, { db, provider: { outboundCall: async () => { providerCalls += 1; } } }), { statusCode: 404 });
  assert.equal(providerCalls, 0);
});

test("employee picker response contains branch and department IDs while remaining tenant scoped", async () => {
  let query;
  const mockEmployee = { id: "synthetic-employee", firstName: "Synthetic", lastName: "Person", employeeCode: "EMP-TEST", branch: { id: "branch-a", name: "Synthetic Branch" }, department: { id: "department-a", name: "Synthetic Department" } };
  const result = await yazhini.listEligibleEmployees(tenantUser, { employee: { findMany: async (arg) => { query = arg; return [mockEmployee]; } } });
  assert.equal(query.where.organizationId, "org-a");
  assert.deepEqual(query.select.branch.select, { id: true, name: true });
  assert.deepEqual(query.select.department.select, { id: true, name: true });
  assert.deepEqual(result, [mockEmployee]);
});

test("provider adapter uses Exotel Connect Voice AI with server-side Basic auth and synthetic payload", async () => {
  let request;
  const provider = yazhini.createExotelProvider({ apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", callerId: "synthetic-exophone", streamUrl: "wss://synthetic.invalid/bot", fetchImpl: async (url, init) => { request = { url, init }; return { ok: true, json: async () => ({ Call: { Sid: "sid-test", Status: "queued" } }) }; } });
  const response = await provider.outboundCall({ to: "+15550001000", callId: "call-test", customField: "yazhini:call-test" });
  assert.equal(request.url, "https://api.in.exotel.com/v1/Accounts/acct-test/Calls/connect.json");
  assert.equal(request.init.headers.Authorization, `Basic ${Buffer.from("test-key:test-token").toString("base64")}`);
  const form = new URLSearchParams(request.init.body);
  assert.equal(form.get("From"), "+15550001000");
  assert.equal(form.get("CallerId"), "synthetic-exophone");
  assert.equal(form.get("StreamType"), "bidirectional");
  assert.equal(form.get("Record"), "false");
  assert.equal(form.get("CustomField"), "yazhini:call-test");
  assert.equal(response.Call.Sid, "sid-test");
});

test("provider adapter sends authenticated HTTPS status callback only when separately configured", async () => {
  let request;
  const provider = yazhini.createExotelProvider({ apiKey: "key", apiToken: "token", accountSid: "acct", callerId: "number", streamUrl: "wss://synthetic.invalid/bot", callbackUrl: "https://hrms.invalid/api/ai/yazhini/provider-webhook", callbackToken: "mock-callback-secret", fetchImpl: async (url, init) => { request = init; return { ok: true, json: async () => ({ Call: { Sid: "sid", Status: "queued" } }) }; } });
  await provider.outboundCall({ to: "+15550001000", callId: "call-a" });
  const form = new URLSearchParams(request.body);
  assert.match(form.get("StatusCallback"), /^https:\/\/hrms\.invalid/);
  assert.equal(new URL(form.get("StatusCallback")).searchParams.get("token"), "mock-callback-secret");
  assert.deepEqual(form.getAll("StatusCallbackEvents[]"), ["answered", "terminal"]);
});

test("provider adapter targets an Exotel managed Voice Agent only through a trusted App Bazaar flow contract", async () => {
  let request;
  const provider = yazhini.createExotelProvider({ apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", region: "in", mode: "voice-agent-flow", callerId: "synthetic-exophone", flowUrl: "https://my.in.exotel.com/acct-test/exoml/start_voice/12345", callbackUrl: "https://hrms.invalid/api/ai/yazhini/provider-webhook", callbackToken: "mock-callback-secret", fetchImpl: async (url, init) => { request = { url, init }; return { ok: true, json: async () => ({ Call: { Sid: "flow-sid", Status: "queued" } }) }; } });
  const result = await provider.outboundCall({ to: "+15550001000", callId: "call-flow" });
  const form = new URLSearchParams(request.init.body);
  assert.equal(form.get("Url"), "https://my.in.exotel.com/acct-test/exoml/start_voice/12345");
  assert.equal(form.has("StreamUrl"), false);
  assert.equal(form.get("CustomField"), "yazhini:call-flow");
  assert.deepEqual(form.getAll("StatusCallbackEvents[]"), []);
  assert.equal(new URL(form.get("StatusCallback")).searchParams.get("token"), "mock-callback-secret");
  assert.equal(result.Call.Sid, "flow-sid");
});

test("validates a dedicated Exotel callback token with constant-time comparison", () => {
  assert.equal(yazhini.verifyExotelCallbackToken("callback-secret", "callback-secret"), true);
  assert.equal(yazhini.verifyExotelCallbackToken("wrong", "callback-secret"), false);
  assert.equal(yazhini.verifyExotelCallbackToken("", "callback-secret"), false);
});

test("maps only correlated Exotel call IDs to scoped status updates", async () => {
  const updates = [];
  const db = { yazhiniCall: { updateMany: async (params) => { updates.push(params); return { count: 1 }; } } };
  assert.deepEqual(await yazhini.processExotelStatus({ CallSid: "synthetic-sid", Status: "no-answer" }, db), { accepted: true });
  assert.equal(updates[0].where.providerCallSid, "synthetic-sid");
  assert.equal(updates[0].data.status, "NO_ANSWER");
  assert.deepEqual(await yazhini.processExotelStatus({ Status: "completed" }, db), { accepted: false });
});

test("tool outcome capture requires a shared secret and updates only active calls", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "synthetic-tool-secret";
  const updates = [];
  const db = { yazhiniCall: { updateMany: async (arg) => { updates.push(arg); return { count: 1 }; } } };
  await assert.rejects(() => yazhini.captureToolOutcome({ callId: "call-a", outcomeCode: "REASON_CAPTURED" }, "bad", db), { statusCode: 401 });
  assert.deepEqual(await yazhini.captureToolOutcome({ callId: "call-a", outcomeCode: "REASON_CAPTURED", missingPunchReason: "Transit delay" }, "synthetic-tool-secret", db), { accepted: true });
  assert.ok(updates[0].where.purpose.in.includes("MISSING_PUNCH"));
  assert.equal(updates[0].data.capturedReason, "Transit delay");
  assert.deepEqual(updates[0].where.status.in, ["INITIATING", "IN_PROGRESS"]);
});

test("call context returns only purpose-scoped, tenant-scoped HR facts", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "context-secret";
  let leaveQuery;
  const db = {
    yazhiniCall: { findFirst: async (query) => { assert.equal(query.where.id, "call-leave"); return { organizationId: "org-a", employeeId: "employee-a", purpose: "LEAVE_STATUS", employee: { firstName: "Synthetic", lastName: "Worker", shift: null } }; } },
    leaveRequest: { findMany: async (query) => { leaveQuery = query; return [{ status: "PENDING", startDate: "2026-12-25", endDate: "2026-12-26", totalDays: 2, leaveType: { name: "Casual leave" }, reason: "private details are not selected" }]; } },
  };
  const result = await yazhini.getCallContext({ callId: "call-leave" }, "context-secret", db);
  assert.equal(leaveQuery.where.organizationId, "org-a");
  assert.equal(leaveQuery.where.employeeId, "employee-a");
  assert.equal(result.leaveRequests[0].leaveType, "Casual leave");
  assert.equal(Object.hasOwn(result.leaveRequests[0], "reason"), false);
  assert.equal(Object.hasOwn(result, "overtimeRequests"), false);
});

test("an employee ID or spoken-name equivalent alone cannot access a call context", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "context-secret";
  await assert.rejects(() => yazhini.getCallContext({ employeeId: "employee-a", employeeName: "Synthetic Worker" }, undefined, { yazhiniCall: { findFirst: async () => assert.fail("must not query HR data") } }), { statusCode: 401 });
});

test("both provider modes remain non-dispatchable until trusted per-call context propagation is verified", async () => {
  configure();
  for (const mode of ["agentstream", "voice-agent-flow"]) {
    process.env.YAZHINI_EXOTEL_MODE = mode;
    process.env.YAZHINI_EXOTEL_FLOW_URL = "https://my.in.exotel.com/acct-test/exoml/start_voice/12345";
    delete process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED;
    const status = yazhini.getStatus();
    assert.equal(status.canInitiate, false);
    assert.ok(status.missing.includes("YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED"));
    await assert.rejects(() => yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true }), { code: "YAZHINI_PROVIDER_NOT_CONFIGURED" });
  }
});

test("reports a precise migration prerequisite instead of a generic history failure", async () => {
  const db = { yazhiniCall: { findMany: async () => { throw Object.assign(new Error("table missing"), { code: "P2021" }); } } };
  await assert.rejects(() => yazhini.listCalls(tenantUser, {}, db), { statusCode: 503, code: "YAZHINI_MIGRATION_REQUIRED", message: "Yazhini call-history migration is not applied on this database." });
});

test("local mocked HR flow goes from a consented call to a captured reason and completed status", async () => {
  configure();
  const state = { call: null };
  const db = {
    employee: { findFirst: async (query) => query.where.organizationId === "org-a" ? { id: "employee-a", firstName: "Synthetic", lastName: "Worker", phone: "+15550001001", shift: null } : null },
    organization: { findFirst: async () => ({ name: "Synthetic Org" }) },
    yazhiniCall: {
      create: async ({ data }) => (state.call = { id: "flow-call", ...data }),
      update: async ({ data }) => Object.assign(state.call, data),
      updateMany: async ({ where, data }) => {
        if (state.call?.id !== where.id && state.call?.providerCallSid !== where.providerCallSid) return { count: 0 };
        Object.assign(state.call, data); return { count: 1 };
      },
    },
  };
  const created = await yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true }, { db, provider: { outboundCall: async () => ({ Call: { Sid: "flow-sid", Status: "in-progress" } }) } });
  assert.equal(created.status, "IN_PROGRESS");
  process.env.YAZHINI_TOOL_SHARED_SECRET = "local-tool-secret";
  const captured = await yazhini.captureToolOutcome({ callId: "flow-call", outcomeCode: "REASON_CAPTURED", missingPunchReason: "Metro service was delayed" }, "local-tool-secret", db);
  assert.equal(captured.accepted, true);
  await yazhini.processExotelStatus({ CallSid: "flow-sid", Status: "completed" }, db);
  assert.equal(state.call.status, "COMPLETED");
  assert.equal(state.call.capturedReason, "Metro service was delayed");
});

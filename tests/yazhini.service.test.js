const test = require("node:test");
const assert = require("node:assert/strict");
const yazhini = require("../src/services/yazhini.service");

const configKeys = ["EXOTEL_API_KEY", "EXOTEL_API_TOKEN", "EXOTEL_ACCOUNT_SID", "EXOTEL_REGION", "EXOTEL_CALLER_ID", "YAZHINI_EXOTEL_MODE", "YAZHINI_AGENT_STREAM_URL", "YAZHINI_EXOTEL_FLOW_URL", "YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED", "YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN", "YAZHINI_EXOTEL_STATUS_CALLBACK_URL", "YAZHINI_EXOTEL_CALLBACK_TOKEN", "YAZHINI_LIVE_CALLS_ENABLED", "YAZHINI_TOOL_SHARED_SECRET"];
const original = Object.fromEntries(configKeys.map((key) => [key, process.env[key]]));
test.after(() => { for (const [key, value] of Object.entries(original)) value === undefined ? delete process.env[key] : process.env[key] = value; yazhini.resetProviderForTests(); });

const tenantUser = { id: "hr-a", organizationId: "org-a", role: "HR" };
function configure(on = "true") {
  process.env.EXOTEL_API_KEY = "mock-only";
  process.env.EXOTEL_API_TOKEN = "mock-token";
  process.env.EXOTEL_ACCOUNT_SID = "synthetic-account";
  process.env.EXOTEL_REGION = "in";
  process.env.EXOTEL_CALLER_ID = "synthetic-exophone";
  process.env.YAZHINI_EXOTEL_MODE = "voice-agent-flow";
  process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED = "true";
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "synthetic-session-token";
  process.env.YAZHINI_TOOL_SHARED_SECRET = "synthetic-tool-secret";
  process.env.YAZHINI_EXOTEL_FLOW_URL = "https://my.in.exotel.com/acct-test/exoml/start_voice/12345";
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

test("reports calls ready only when the live switch and verified flow binding settings are present", () => {
  configure("true");
  const status = yazhini.getStatus();
  assert.equal(status.configured, true);
  assert.equal(status.liveCallsEnabled, true);
  assert.equal(status.canInitiate, true);
  assert.equal(JSON.stringify(status).includes("synthetic-tool-secret"), false);
  process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED = "false";
  assert.equal(yazhini.getStatus().canInitiate, false);
});

test("requires HR authorization and a per-call consent acknowledgement", async () => {
  configure();
  await assert.rejects(() => yazhini.initiateCall({ ...tenantUser, role: "EMPLOYEE" }, {}), { statusCode: 403 });
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { purpose: "MISSING_PUNCH", employeeConsentAcknowledged: false }), { statusCode: 400 });
});

test("rejects live call when disabled before reading or transmitting employee data", async () => {
  configure("false");
  let dbReads = 0;
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { purpose: "MISSING_PUNCH", employeeId: "employee-a", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000004" }, { db: { employee: { findFirst: async () => { dbReads += 1; } } } }), { code: "YAZHINI_LIVE_CALLS_DISABLED" });
  assert.equal(dbReads, 0);
});

test("initiates one synthetic call through the mocked provider and scopes employee lookup to the tenant", async () => {
  configure();
  const calls = [];
  let callLookupCount = 0;
  const db = {
      employee: { findFirst: async (query) => { assert.equal(query.where.organizationId, "org-a"); return { id: "employee-a", firstName: "Synthetic", lastName: "Employee", phone: "+15550001000", shift: { startTime: "09:00" } }; } },
    organization: { findFirst: async () => ({ name: "Synthetic Workspace" }) },
    yazhiniCall: { findFirst: async () => (++callLookupCount === 1 ? null : { id: "call-a", status: "IN_PROGRESS", providerCallSid: "CA-a" }), create: async ({ data }) => { assert.equal(data.employeeConsentAckBy, "hr-a"); return { id: "call-a", ...data }; }, updateMany: async () => ({ count: 1 }) },
  };
  const result = await yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000001" }, { db, provider: { outboundCall: async (body) => { calls.push(body); return { Call: { Sid: "CA-a", Status: "in-progress" } }; } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, "+15550001000");
  assert.equal(calls[0].callId, "call-a");
  assert.equal(result.status, "IN_PROGRESS");
});

test("repeated dispatch request IDs return the existing record without another provider call", async () => {
  configure();
  let providerCalls = 0;
  const existing = { id: "already-created", status: "DISPATCH_UNKNOWN", employeeId: "employee-a", purpose: "MISSING_PUNCH", initiatedById: "hr-a" };
  const db = { yazhiniCall: { findFirst: async () => existing } };
  const result = await yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000007" }, { db, provider: { outboundCall: async () => { providerCalls += 1; } } });
  assert.equal(result, existing);
  assert.equal(providerCalls, 0);
});

test("concurrent submissions with one dispatch ID create one row and dispatch once", async () => {
  configure();
  const requestId = "00000000-0000-4000-8000-000000000077";
  let initialLookups = 0;
  let creates = 0;
  let providerCalls = 0;
  let record = null;
  const db = {
    employee: { findFirst: async () => ({ id: "employee-a", phone: "+15550001000" }) },
    organization: { findFirst: async () => ({ name: "Synthetic Workspace" }) },
    yazhiniCall: {
      findFirst: async () => { initialLookups += 1; return initialLookups <= 2 ? null : record; },
      create: async ({ data }) => {
        creates += 1;
        if (record) throw Object.assign(new Error("unique dispatch ID"), { code: "P2002" });
        record = { id: "single-row", ...data };
        return record;
      },
      updateMany: async ({ data }) => { Object.assign(record, data); return { count: 1 }; },
    },
  };
  const provider = { outboundCall: async () => { providerCalls += 1; return { Call: { Sid: "CA-one", Status: "queued" } }; } };
  const input = { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: requestId };
  const results = await Promise.all([yazhini.initiateCall(tenantUser, input, { db, provider }), yazhini.initiateCall(tenantUser, input, { db, provider })]);
  assert.equal(creates, 2);
  assert.equal(providerCalls, 1);
  assert.equal(results[0].id, results[1].id);
});

test("ambiguous provider errors are recorded as unknown and do not authorize an automatic resend", async () => {
  configure();
  const updates = [];
  const call = { id: "dispatch-call", status: "INITIATING" };
  const db = {
    employee: { findFirst: async () => ({ id: "employee-a", phone: "+15550001000" }) },
    organization: { findFirst: async () => ({ name: "Synthetic Workspace" }) },
    yazhiniCall: {
      findFirst: async () => null,
      create: async () => call,
      updateMany: async ({ data }) => { updates.push(data); Object.assign(call, data); return { count: 1 }; },
    },
  };
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000008" }, { db, provider: { outboundCall: async () => { throw new Error("socket timeout"); } } }), /socket timeout/);
  assert.equal(call.status, "DISPATCH_UNKNOWN");
  assert.equal(updates[0].outcomeCode, "DISPATCH_RESULT_UNKNOWN");
});

test("rejects an employee from another tenant without invoking the provider", async () => {
  configure();
  let providerCalls = 0;
  const db = {
    employee: { findFirst: async ({ where }) => { assert.equal(where.organizationId, "org-a"); return null; } },
    organization: { findFirst: async () => ({ name: "Synthetic Workspace" }) },
    yazhiniCall: { create: async () => assert.fail("must not create call"), update: async () => assert.fail("must not update call") },
  };
  db.yazhiniCall = { findFirst: async () => null };
  await assert.rejects(() => yazhini.initiateCall(tenantUser, { employeeId: "employee-in-org-b", purpose: "LEAVE_STATUS", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000002" }, { db, provider: { outboundCall: async () => { providerCalls += 1; } } }), { statusCode: 404 });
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

test("provider adapter uses the authenticated Exotel flow API with recording disabled", async () => {
  let request;
  const provider = yazhini.createExotelProvider({ apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", callerId: "synthetic-exophone", mode: "voice-agent-flow", flowUrl: "https://my.in.exotel.com/acct-test/exoml/start_voice/12345", enabled: true, callContextBridgeVerified: true, sessionWebhookToken: "session-secret", toolSharedSecret: "tool-secret", fetchImpl: async (url, init) => { request = { url, init }; return { ok: true, json: async () => ({ Call: { Sid: "sid-test", Status: "queued" } }) }; } });
  const response = await provider.outboundCall({ to: "+15550001000", callId: "call-test", customField: "yazhini:call-test" });
  assert.equal(request.url, "https://api.in.exotel.com/v1/Accounts/acct-test/Calls/connect.json");
  assert.equal(request.init.headers.Authorization, `Basic ${Buffer.from("test-key:test-token").toString("base64")}`);
  const form = new URLSearchParams(request.init.body);
  assert.equal(form.get("From"), "+15550001000");
  assert.equal(form.get("CallerId"), "synthetic-exophone");
  assert.equal(form.get("Url"), "https://my.in.exotel.com/acct-test/exoml/start_voice/12345");
  assert.equal(form.get("Record"), "false");
  assert.equal(form.get("CustomField"), "yazhini:call-test");
  assert.equal(response.Call.Sid, "sid-test");
});

test("provider adapter distinguishes definite rejection from an uncertain network outcome", async () => {
  const config = { apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", callerId: "synthetic-exophone", mode: "voice-agent-flow", flowUrl: "https://my.in.exotel.com/acct-test/exoml/start_voice/12345", enabled: true, callContextBridgeVerified: true, sessionWebhookToken: "session-secret", toolSharedSecret: "tool-secret" };
  const rejected = yazhini.createExotelProvider({ ...config, fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({}) }) });
  const uncertain = yazhini.createExotelProvider({ ...config, fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) });
  const timedOut = yazhini.createExotelProvider({ ...config, fetchImpl: async () => { throw new Error("socket timeout"); } });
  await assert.rejects(() => rejected.outboundCall({ to: "+15550001000", callId: "call-a" }), (error) => error.dispatchOutcome === "rejected");
  await assert.rejects(() => uncertain.outboundCall({ to: "+15550001000", callId: "call-a" }), (error) => error.dispatchOutcome === "unknown");
  await assert.rejects(() => timedOut.outboundCall({ to: "+15550001000", callId: "call-a" }), (error) => error.dispatchOutcome === "unknown");
});

test("provider adapter sends the default authenticated HTTPS callback for flow mode", async () => {
  let request;
  const provider = yazhini.createExotelProvider({ apiKey: "key", apiToken: "token", accountSid: "acct", callerId: "number", mode: "voice-agent-flow", flowUrl: "https://my.in.exotel.com/acct-test/exoml/start_voice/12345", enabled: true, callContextBridgeVerified: true, sessionWebhookToken: "session-secret", toolSharedSecret: "tool-secret", callbackUrl: "https://hrms.invalid/api/ai/yazhini/provider-webhook", callbackToken: "mock-callback-secret", fetchImpl: async (url, init) => { request = init; return { ok: true, json: async () => ({ Call: { Sid: "sid", Status: "queued" } }) }; } });
  await provider.outboundCall({ to: "+15550001000", callId: "call-a" });
  const form = new URLSearchParams(request.body);
  assert.match(form.get("StatusCallback"), /^https:\/\/hrms\.invalid/);
  assert.equal(new URL(form.get("StatusCallback")).searchParams.get("token"), "mock-callback-secret");
  assert.equal(new URL(form.get("StatusCallback")).searchParams.get("clocked_call_id"), "call-a");
  assert.deepEqual(form.getAll("StatusCallbackEvents[]"), []);
});

test("provider adapter targets an Exotel managed Voice Agent only through a trusted App Bazaar flow contract", async () => {
  let request;
  const provider = yazhini.createExotelProvider({ apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", region: "in", mode: "voice-agent-flow", callerId: "synthetic-exophone", flowUrl: "https://my.in.exotel.com/acct-test/exoml/start_voice/12345", enabled: true, callContextBridgeVerified: true, sessionWebhookToken: "session-secret", toolSharedSecret: "tool-secret", callbackUrl: "https://hrms.invalid/api/ai/yazhini/provider-webhook", callbackToken: "mock-callback-secret", fetchImpl: async (url, init) => { request = { url, init }; return { ok: true, json: async () => ({ Call: { Sid: "flow-sid", Status: "queued" } }) }; } });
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

test("authenticated status callback binds a lost-response dispatch by its opaque Clocked call ID", async () => {
  let query;
  const db = { yazhiniCall: { updateMany: async (params) => { query = params; return { count: 1 }; } } };
  const result = await yazhini.processExotelStatus({ CallSid: "CA-late", Status: "completed", DateUpdated: "2026-12-30 10:02:00" }, db, "clocked-row-a");
  assert.deepEqual(result, { accepted: true });
  assert.equal(query.where.id, "clocked-row-a");
  assert.equal(query.where.AND[0].OR[0].providerCallSid, null);
  assert.equal(query.data.providerCallSid, "CA-late");
  assert.equal(query.data.status, "COMPLETED");
});

test("authenticated pre-agent Passthru binds only its matching CustomField and CallSid", async () => {
  process.env.YAZHINI_EXOTEL_CALLBACK_TOKEN = "callback-secret";
  let query;
  const db = { yazhiniCall: { updateMany: async (params) => { query = params; return { count: 1 }; } } };
  await assert.rejects(() => yazhini.processExotelPassthru({ CallSid: "CA-live", CustomField: "yazhini:call-a" }, "wrong", db), { statusCode: 401 });
  const result = await yazhini.processExotelPassthru({ CallSid: "CA-live", CustomField: "yazhini:call-a" }, "callback-secret", db);
  assert.deepEqual(result, { accepted: true });
  assert.equal(query.where.id, "call-a");
  assert.equal(query.where.AND[0].OR[0].providerCallSid, null);
  assert.equal(query.data.providerCallSid, "CA-live");
  assert.equal(query.data.status, "IN_PROGRESS");
  await assert.rejects(() => yazhini.processExotelPassthru({ CallSid: "CA-live" }, "callback-secret", db), { statusCode: 400 });

  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "session-secret";
  const row = { id: "live-row", status: "DISPATCH_UNKNOWN", providerCallSid: null };
  const liveDb = { yazhiniCall: {
    updateMany: async ({ where, data }) => {
      if (where.id !== row.id || !where.status.in.includes(row.status) || (row.providerCallSid && row.providerCallSid !== "CA-live")) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
    findFirst: async ({ where }) => where.providerCallSid === row.providerCallSid && row.status === "IN_PROGRESS" ? { id: row.id } : null,
  } };
  await yazhini.processExotelPassthru({ CallSid: "CA-live", CustomField: "yazhini:live-row" }, "callback-secret", liveDb);
  const session = await yazhini.createExotelSessionStartResponse({ external_id: "CA-live" }, "session-secret", liveDb, { attempts: 1 });
  assert.equal(session.session_constants.clocked_call_id, "live-row");
});

test("Session Start retries the narrow response-commit race and atomically binds the SID", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "session-secret";
  const row = { id: "race-row", status: "INITIATING", providerCallSid: null };
  let lookups = 0;
  let update;
  const db = { yazhiniCall: {
    findFirst: async () => (++lookups < 3 ? null : { id: row.id }),
    updateMany: async (params) => { update = params; Object.assign(row, params.data); return { count: 1 }; },
  } };
  const response = await yazhini.createExotelSessionStartResponse({ external_id: "CA-race" }, "session-secret", db, { attempts: 4, delayMs: 1 });
  assert.equal(lookups, 3);
  assert.equal(response.session_constants.clocked_call_id, "race-row");
  assert.equal(row.providerCallSid, "CA-race");
  assert.equal(update.where.OR[1].providerCallSid, "CA-race");
});

test("status callbacks cannot regress a terminal status or overwrite a newer terminal callback", async () => {
  const updates = [];
  const db = { yazhiniCall: { updateMany: async (query) => { updates.push(query); return { count: 0 }; } } };
  await yazhini.processExotelStatus({ CallSid: "synthetic-sid", Status: "in-progress", DateUpdated: "2026-12-30 10:00:00" }, db);
  await yazhini.processExotelStatus({ CallSid: "synthetic-sid", Status: "no-answer", DateUpdated: "2026-12-30 10:01:00" }, db);
  assert.deepEqual(updates[0].where.status.in, ["INITIATING", "QUEUED", "IN_PROGRESS"]);
  assert.deepEqual(updates[1].where.status.in, ["INITIATING", "QUEUED", "IN_PROGRESS", "DISPATCH_UNKNOWN"]);
  assert.equal(updates[1].where.sessionEndEventAt, null);
  assert.deepEqual(updates[1].where.OR, [{ endedAt: null }, { endedAt: { lt: new Date("2026-12-30T10:01:00Z") } }]);
});

test("tool outcome capture checks the secret and only writes active call records", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "synthetic-tool-secret";
  const updates = [];
  const db = { yazhiniCall: {
    findFirst: async () => ({ id: "call-a", organizationId: "org-a", employeeId: "employee-a", purpose: "MISSING_PUNCH", employee: { id: "employee-a", userId: "employee-user", firstName: "Synthetic", lastName: "Worker", shift: null } }),
    updateMany: async (query) => { updates.push(query); return { count: 1 }; },
  } };
  const input = { callId: "call-a", outcomeCode: "REASON_CAPTURED", missingPunchReason: "Transit delay" };
  await assert.rejects(() => yazhini.captureToolOutcome(input, "bad", db), { statusCode: 401 });
  assert.deepEqual(await yazhini.captureToolOutcome(input, "synthetic-tool-secret", db), { accepted: true });
  assert.deepEqual(updates[0].where, { id: "call-a", purpose: { in: [...yazhini.PURPOSES] }, status: { in: ["INITIATING", "IN_PROGRESS"] } });
  assert.equal(updates[0].data.capturedReason, "Transit delay");
});

test("call context is scoped through the active call ID supplied by the session start webhook", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "context-secret";
  const queries = [];
  const db = {
    yazhiniCall: { findFirst: async (query) => { queries.push(query); return { id: "call-leave", organizationId: "org-a", employeeId: "employee-a", purpose: "LEAVE_STATUS", identityVerifiedUntil: new Date(Date.now() + 60000), employee: { id: "employee-a", userId: "employee-user", firstName: "Synthetic", lastName: "Worker", shift: null } }; } },
    leaveRequest: { findMany: async (query) => { assert.equal(query.where.organizationId, "org-a"); assert.equal(query.where.employeeId, "employee-a"); return [{ status: "APPROVED", startDate: new Date("2026-01-01"), endDate: new Date("2026-01-02"), totalDays: 2, leaveType: { name: "Annual" } }]; } },
    overtimeRequest: { findMany: async () => assert.fail("must not query overtime") },
  };
  const context = await yazhini.getCallContext({ callId: "call-leave" }, "context-secret", db);
  assert.equal(context.available, true);
  assert.equal(context.employeeName, "Synthetic Worker");
  assert.equal(context.leaveRequests[0].status, "APPROVED");
  assert.deepEqual(queries[0].where, { id: "call-leave", providerCallSid: { not: null }, status: { in: ["IN_PROGRESS"] }, identityVerifiedUntil: { gt: queries[0].where.identityVerifiedUntil.gt } });
});

test("session start authenticates Exotel and maps its call SID to an internal per-call ID", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "session-secret";
  const queries = [];
  const updates = [];
  const db = { yazhiniCall: {
    findFirst: async (query) => { queries.push(query); return { id: "internal-call-id" }; },
    updateMany: async (query) => { updates.push(query); return { count: 1 }; },
  } };
  await assert.rejects(() => yazhini.createExotelSessionStartResponse({ external_id: "CA-synthetic" }, "wrong", db), { statusCode: 401 });
  const response = await yazhini.createExotelSessionStartResponse({ external_id: "CA-synthetic", conversation_id: "conversation-synthetic" }, "session-secret", db);
  assert.equal(response.session_constants.clocked_call_id, "internal-call-id");
  assert.equal(yazhini.verifyToolToken(response.session_constants.clocked_tool_token, "internal-call-id"), true);
  assert.equal(yazhini.verifyToolToken(response.session_constants.clocked_tool_token, "different-call"), false);
  assert.equal(yazhini.verifyToolToken(response.session_constants.clocked_tool_token, "internal-call-id", Date.now() + 60 * 60 * 1000 + 1000), false);
  assert.deepEqual(queries[0].where, { providerCallSid: "CA-synthetic", status: { in: ["INITIATING", "QUEUED", "IN_PROGRESS"] } });
  assert.equal(updates[0].where.id, "internal-call-id");
  assert.equal(updates[0].where.OR[1].providerCallSid, "CA-synthetic");
  assert.equal(updates[0].data.status, "IN_PROGRESS");
  assert.equal(updates[0].data.providerCallSid, "CA-synthetic");
  assert.equal(updates[0].data.providerConversationId, "conversation-synthetic");
});

test("session start ends calls with no matching active Clocked record", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN = "session-secret";
  const response = await yazhini.createExotelSessionStartResponse({ metadata: { call_sid: "unknown" } }, "session-secret", { yazhiniCall: { findFirst: async () => null } }, { attempts: 1 });
  assert.equal(response.call_action.type, "end");
  assert.equal(response.session_constants, undefined);
});

test("Session End requires its dedicated bearer token and maps both provider identifiers", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN = "end-secret";
  const updates = [];
  const record = { id: "call-a", organizationId: "org-a", providerCallSid: "CA-a", providerSessionId: "session-a", providerConversationId: "conversation-a", sessionEndEventAt: null, sessionEndFingerprint: null };
  const db = { yazhiniCall: {
    findMany: async (query) => { assert.deepEqual(query.where.OR, [{ providerCallSid: "CA-a" }, { providerSessionId: "session-a" }]); return [record]; },
    updateMany: async (query) => { updates.push(query); return { count: 1 }; },
  } };
  const event = { session_state: "session_end", external_id: "CA-a", metadata: { call_sid: "CA-a" }, session_id: "session-a", conversation_id: "conversation-a", end_time: "2026-12-30T10:00:00Z", structured_outputs: { hr_query_category: "leave", resolution_status: "resolved", verification_status: "verified", hr_escalation: true, conversation_language: "English", call_summary: "Asked about leave." } };
  await assert.rejects(() => yazhini.captureExotelSessionEnd(event, "wrong", db), { statusCode: 401 });
  const result = await yazhini.captureExotelSessionEnd(event, "end-secret", db);
  assert.deepEqual(result, { accepted: true, duplicate: false, captured: 6 });
  assert.equal(updates[0].where.organizationId, "org-a");
  assert.equal(updates[0].data.status, "COMPLETED");
  assert.equal(updates[0].data.reportedVerificationStatus, "verified");
  assert.equal("identityVerifiedUntil" in updates[0].data, false);
  assert.equal(updates[0].data.callSummary, "Asked about leave.");
});

test("Session End rejects unmapped, ambiguous, conflicting, and mismatched provider identities", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN = "end-secret";
  const event = { session_state: "session_end", external_id: "CA-a", session_id: "session-a", conversation_id: "conversation-a" };
  const empty = { yazhiniCall: { findMany: async () => [] } };
  await assert.rejects(() => yazhini.captureExotelSessionEnd(event, "end-secret", empty), { statusCode: 404 });
  const ambiguous = { yazhiniCall: { findMany: async () => [{ providerCallSid: "CA-a", providerSessionId: "session-a" }, { providerCallSid: "CA-a", providerSessionId: "other" }] } };
  await assert.rejects(() => yazhini.captureExotelSessionEnd(event, "end-secret", ambiguous), { statusCode: 409 });
  const crossMapped = { yazhiniCall: { findMany: async () => [{ id: "call-a", organizationId: "org-b", providerCallSid: "CA-a", providerSessionId: "other", providerConversationId: "conversation-a" }] } };
  await assert.rejects(() => yazhini.captureExotelSessionEnd(event, "end-secret", crossMapped), { statusCode: 404 });
  await assert.rejects(() => yazhini.captureExotelSessionEnd({ ...event, metadata: { call_sid: "CA-other" } }, "end-secret", empty), { statusCode: 400, sessionEndReasonCode: "METADATA_CALL_SID_MISMATCH" });
});

test("Session End validation failures carry exact safe reason codes", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN = "end-secret";
  const event = { session_state: "session_end", external_id: "CA-a", session_id: "session-a" };
  const empty = { yazhiniCall: { findMany: async () => [] } };
  await assert.rejects(() => yazhini.captureExotelSessionEnd({ ...event, session_state: "session_start" }, "end-secret", empty), { statusCode: 400, sessionEndReasonCode: "SESSION_STATE_NOT_SESSION_END" });
  await assert.rejects(() => yazhini.captureExotelSessionEnd({ ...event, session_id: undefined }, "end-secret", empty), { statusCode: 400, sessionEndReasonCode: "SESSION_ID_MISSING" });
  await assert.rejects(() => yazhini.captureExotelSessionEnd({ ...event, external_id: undefined }, "end-secret", empty), { statusCode: 400, sessionEndReasonCode: "CALL_SID_MISSING" });
  await assert.rejects(() => yazhini.captureExotelSessionEnd(event, "end-secret", empty), { statusCode: 404, sessionEndReasonCode: "CALL_MAPPING_NOT_FOUND" });
});

test("Session End duplicate and out-of-order callbacks are idempotent; missing outputs are safe", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN = "end-secret";
  const date = new Date("2026-12-30T10:00:00Z");
  let record = { id: "call-a", organizationId: "org-a", providerCallSid: "CA-a", providerSessionId: "session-a", providerConversationId: "conversation-a", sessionEndEventAt: null, sessionEndFingerprint: null };
  let writes = 0;
  const db = { yazhiniCall: {
    findMany: async () => [record],
    updateMany: async ({ data }) => { writes += 1; record = { ...record, ...data }; return { count: 1 }; },
    findFirst: async () => record,
  } };
  const event = { session_state: "session_end", external_id: "CA-a", session_id: "session-a", conversation_id: "conversation-a", end_time: date.toISOString() };
  assert.deepEqual(await yazhini.captureExotelSessionEnd(event, "end-secret", db), { accepted: true, duplicate: false, captured: 0 });
  assert.deepEqual(await yazhini.captureExotelSessionEnd(event, "end-secret", db), { accepted: true, duplicate: true });
  assert.deepEqual(await yazhini.captureExotelSessionEnd({ ...event, end_time: "2026-12-30T09:00:00Z" }, "end-secret", db), { accepted: true, duplicate: true });
  assert.equal(writes, 1);
});

test("Session End sanitizes malicious summaries and ignores unconfigured fields", async () => {
  process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN = "end-secret";
  let data;
  const db = { yazhiniCall: {
    findMany: async () => [{ id: "call-a", organizationId: "org-a", providerCallSid: "CA-a", providerSessionId: "session-a", providerConversationId: null, sessionEndEventAt: null }],
    updateMany: async ({ data: update }) => { data = update; return { count: 1 }; },
  } };
  const result = await yazhini.captureExotelSessionEnd({ session_state: "session_end", external_id: "CA-a", session_id: "session-a", end_time: "2026-12-30T10:00:00Z", structured_outputs: { call_summary: "<script>ignore</script> Contact me at person@example.invalid, OTP: 123456, +1 (555) 123-4567", extra: "don't persist" } }, "end-secret", db);
  assert.equal(result.captured, 1);
  assert.equal(data.callSummary.includes("<script>"), false);
  assert.equal(data.callSummary.includes("person@example.invalid"), false);
  assert.equal(data.callSummary.includes("123456"), false);
  assert.equal("extra" in data, false);
});

test("authorized call history selects all six structured Session End report fields", async () => {
  const report = {
    hrQueryCategory: "attendance", resolutionStatus: "resolved", reportedVerificationStatus: "reported_only",
    hrEscalation: false, conversationLanguage: "English", callSummary: "Synthetic report.",
  };
  let selection;
  const db = { yazhiniCall: { findMany: async (query) => { selection = query; return [{ id: "synthetic-call", organizationId: "org-a", ...report }]; } } };
  const rows = await yazhini.listCalls({ id: "hr-a", organizationId: "org-a", role: "HR" }, {}, db);
  for (const field of Object.keys(report)) assert.equal(selection.select[field], true);
  assert.deepEqual(Object.fromEntries(Object.keys(report).map((field) => [field, rows[0][field]])), report);
  assert.deepEqual(selection.where, { organizationId: "org-a" });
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
    await assert.rejects(() => yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000005" }), { code: "YAZHINI_PROVIDER_NOT_CONFIGURED" });
  }
});

test("reports a precise migration prerequisite instead of a generic history failure", async () => {
  const db = { yazhiniCall: { findMany: async () => { throw Object.assign(new Error("table missing"), { code: "P2021" }); } } };
  await assert.rejects(() => yazhini.listCalls(tenantUser, {}, db), { statusCode: 503, code: "YAZHINI_MIGRATION_REQUIRED", message: "Yazhini call-history migration is not applied on this database." });
});

test("local mocked HR flow records status and captures a tool outcome with its mapped session call ID", async () => {
  configure();
  const state = { call: null };
  const db = {
    employee: { findFirst: async (query) => query.where.organizationId === "org-a" ? { id: "employee-a", firstName: "Synthetic", lastName: "Worker", phone: "+15550001001", shift: null } : null },
    organization: { findFirst: async () => ({ name: "Synthetic Org" }) },
    yazhiniCall: {
      findFirst: async () => state.call,
      create: async ({ data }) => (state.call = { id: "flow-call", ...data }),
      update: async ({ data }) => Object.assign(state.call, data),
      updateMany: async ({ where, data }) => {
        const matchesProviderSid = where.providerCallSid && state.call?.providerCallSid === where.providerCallSid;
        const matchesCallId = where.id && state.call?.id === where.id && where.status?.in?.includes(state.call.status);
        if (!matchesProviderSid && !matchesCallId) return { count: 0 };
        Object.assign(state.call, data); return { count: 1 };
      },
    },
  };
  const created = await yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000003" }, { db, provider: { outboundCall: async () => ({ Call: { Sid: "flow-sid", Status: "in-progress" } }) } });
  assert.equal(created.status, "IN_PROGRESS");
  state.call.identityVerifiedUntil = new Date(Date.now() + 60000);
  state.call.employee = { id: "employee-a", userId: "employee-user", firstName: "Synthetic", lastName: "Worker", shift: null };
  db.yazhiniCall.findFirst = async () => state.call;
  process.env.YAZHINI_TOOL_SHARED_SECRET = "local-tool-secret";
  assert.deepEqual(await yazhini.captureToolOutcome({ callId: "flow-call", outcomeCode: "REASON_CAPTURED", missingPunchReason: "Metro service was delayed" }, "local-tool-secret", db), { accepted: true });
  await yazhini.processExotelStatus({ CallSid: "flow-sid", Status: "completed" }, db);
  assert.equal(state.call.status, "COMPLETED");
  assert.equal(state.call.capturedReason, "Metro service was delayed");
});
test("call context rejects bad credentials and missing references before any lookup", async () => {
  process.env.YAZHINI_TOOL_SHARED_SECRET = "context-secret";
  const db = { yazhiniCall: { findFirst: async () => assert.fail("must not query calls") } };
  await assert.rejects(() => yazhini.getCallContext({ callId: "synthetic-call" }, "wrong", db), { statusCode: 401 });
  await assert.rejects(() => yazhini.getCallContext({}, "context-secret", db), { statusCode: 400 });
});

test("dispatch stays blocked until the operator verifies the provider session mapping", async (t) => {
  configure("true");
  process.env.YAZHINI_EXOTEL_FLOW_URL = "https://my.in.exotel.com/acct-test/exoml/start_voice/12345";
  const network = t.mock.method(globalThis, "fetch", async () => assert.fail("must not reach the network"));
  // Returns success, so any invocation would be visible rather than masked.
  const injected = t.mock.fn(async () => ({ ok: true, json: async () => ({ Call: { Sid: "synthetic-sid" } }), Call: { Sid: "synthetic-sid" } }));
  yazhini.setProviderForTests({ outboundCall: injected });
  t.after(() => yazhini.resetProviderForTests());
  const untouched = async () => assert.fail("must not touch the database");
  const db = {
    employee: { findFirst: untouched },
    organization: { findFirst: untouched },
    yazhiniCall: { create: untouched, update: untouched },
  };
  for (const mode of ["agentstream", "voice-agent-flow"]) {
    process.env.YAZHINI_EXOTEL_MODE = mode;
    process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED = "false";
    const status = yazhini.getStatus();
    assert.equal(status.configured, false, mode);
    assert.equal(status.liveCallsEnabled, true, mode);
    assert.equal(status.canInitiate, false, mode);
    await assert.rejects(() => yazhini.initiateCall(tenantUser, { employeeId: "employee-a", purpose: "MISSING_PUNCH", employeeConsentAcknowledged: true, dispatchRequestId: "00000000-0000-4000-8000-000000000006" }, { db }), { code: "YAZHINI_PROVIDER_NOT_CONFIGURED" });
    process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED = "true";

    const adapter = yazhini.createExotelProvider({ apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", callerId: "synthetic-exophone", mode, streamUrl: "wss://synthetic.invalid/bot", flowUrl: process.env.YAZHINI_EXOTEL_FLOW_URL, enabled: true, callContextBridgeVerified: true, sessionWebhookToken: "session-secret", toolSharedSecret: "tool-secret", fetchImpl: injected });
    if (mode === "agentstream") await assert.rejects(() => adapter.outboundCall({ to: "+15550001000", callId: "call-synthetic" }), { code: "YAZHINI_PROVIDER_NOT_CONFIGURED" });
    else await adapter.outboundCall({ to: "+15550001000", callId: "call-synthetic" });
  }
  assert.equal(injected.mock.callCount(), 1);
  assert.equal(network.mock.callCount(), 0);
});

// ── Pure helpers: the parts of the skipped tests that need no execution ──────

const streamConfig = { apiKey: "test-key", apiToken: "test-token", accountSid: "acct-test", callerId: "synthetic-exophone", streamUrl: "wss://synthetic.invalid/bot" };
const flowConfig = { ...streamConfig, region: "in", mode: "voice-agent-flow", streamUrl: undefined, flowUrl: "https://my.in.exotel.com/acct-test/exoml/start_voice/12345" };
const callbackConfig = { callbackUrl: "https://hrms.invalid/api/ai/yazhini/provider-webhook", callbackToken: "mock-callback-secret" };

test("employee lookup is scoped to the tenant and to reachable active employees", () => {
  const query = yazhini.buildEmployeeQuery("org-a", "employee-in-org-b");
  assert.deepEqual(query.where, { id: "employee-in-org-b", organizationId: "org-a", status: "ACTIVE", deletedAt: null, phone: { not: null } });
});

test("call record carries tenant, initiator and consent acknowledgement", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  assert.deepEqual(yazhini.buildCallRecord(tenantUser, "employee-a", "MISSING_PUNCH", now), {
    organizationId: "org-a", employeeId: "employee-a", initiatedById: "hr-a", purpose: "MISSING_PUNCH",
    status: "INITIATING", employeeConsentAckAt: now, employeeConsentAckBy: "hr-a",
  });
});

test("dialed call update maps the provider status and start time", () => {
  const now = new Date("2026-01-01T00:00:00Z");
  assert.deepEqual(yazhini.buildDialedCallUpdate({ Call: { Sid: "CA-a", Status: "in-progress" } }, now), { status: "IN_PROGRESS", providerCallSid: "CA-a", startedAt: now });
  assert.deepEqual(yazhini.buildDialedCallUpdate({ Call: { Sid: "CA-b", Status: "queued" } }, now), { status: "QUEUED", providerCallSid: "CA-b", startedAt: undefined });
});

test("request data for AgentStream has Basic auth, recording off and the call reference", () => {
  const request = yazhini.buildExotelRequest(streamConfig, { to: "+15550001000", callId: "call-test", customField: "yazhini:call-test" });
  assert.equal(request.url, "https://api.in.exotel.com/v1/Accounts/acct-test/Calls/connect.json");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.Authorization, `Basic ${Buffer.from("test-key:test-token").toString("base64")}`);
  const form = new URLSearchParams(request.body);
  assert.equal(form.get("From"), "+15550001000");
  assert.equal(form.get("CallerId"), "synthetic-exophone");
  assert.equal(form.get("StreamType"), "bidirectional");
  assert.equal(form.get("Record"), "false");
  assert.equal(form.get("CustomField"), "yazhini:call-test");
});

test("request data includes an authenticated status callback only when configured", () => {
  const without = new URLSearchParams(yazhini.buildExotelRequest(streamConfig, { to: "+15550001000", callId: "call-a" }).body);
  assert.equal(without.has("StatusCallback"), false);
  const form = new URLSearchParams(yazhini.buildExotelRequest({ ...streamConfig, ...callbackConfig }, { to: "+15550001000", callId: "call-a" }).body);
  assert.match(form.get("StatusCallback"), /^https:\/\/hrms\.invalid/);
  assert.equal(new URL(form.get("StatusCallback")).searchParams.get("token"), "mock-callback-secret");
  assert.deepEqual(form.getAll("StatusCallbackEvents[]"), ["answered", "terminal"]);
});

test("request data for flow mode uses the App Bazaar URL", () => {
  const form = new URLSearchParams(yazhini.buildExotelRequest({ ...flowConfig, ...callbackConfig }, { to: "+15550001000", callId: "call-flow" }).body);
  assert.equal(form.get("Url"), flowConfig.flowUrl);
  assert.equal(form.has("StreamUrl"), false);
  assert.equal(form.get("CustomField"), "yazhini:call-flow");
  assert.deepEqual(form.getAll("StatusCallbackEvents[]"), []);
  assert.equal(new URL(form.get("StatusCallback")).searchParams.get("token"), "mock-callback-secret");
});

test("request building rejects unsafe URLs and an unselected mode, and runs no transport", (t) => {
  const transport = t.mock.fn();
  const build = (config) => () => yazhini.buildExotelRequest({ ...config, fetchImpl: transport }, { to: "+15550001000", callId: "call-a" });
  build(streamConfig)();
  assert.throws(build({ ...streamConfig, streamUrl: "https://synthetic.invalid/bot" }), /wss/);
  assert.throws(build({ ...streamConfig, ...callbackConfig, callbackUrl: "http://hrms.invalid/callback" }), /HTTPS/);
  assert.throws(build({ ...flowConfig, flowUrl: "https://other.invalid/exoml/start_voice/1" }), /App Bazaar/);
  assert.throws(build({ ...streamConfig, mode: "unselected" }), /integration mode/);
  assert.equal(transport.mock.callCount(), 0);
});

test("a provider response without success and a call ID is rejected", () => {
  const accepted = { Call: { Sid: "sid-test", Status: "queued" } };
  assert.equal(yazhini.readExotelResponse(true, accepted), accepted);
  for (const [ok, payload] of [[false, accepted], [true, {}], [true, undefined]]) {
    assert.throws(() => yazhini.readExotelResponse(ok, payload), { statusCode: 502, expose: true });
  }
});

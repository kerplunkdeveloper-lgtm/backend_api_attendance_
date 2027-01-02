#!/usr/bin/env node
"use strict";

// Alpha-only integration check for the 11 Exotel HRMS tools. It creates one
// synthetic employee and two mapped call sessions, verifies one call through
// the real OTP service with an in-memory sender stub, exercises the real HTTP
// tool routes, and removes only this run's fixture rows.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");
const { expectedToolStatus, formatHttpStatusMismatch, buildCleanupPlan } = require("./yazhini-tools-alpha-helpers");

const PROJECT = "/var/www/backend_api_attendance_";
const EXPECTED_HOST = "ip-172-31-6-135";
const EXPECTED_API_HOST = "api-alpha.goclocked.com";
const out = (line) => process.stdout.write(`${line}\n`);
const fail = (message) => { const error = new Error(message); error.safeMessage = message; throw error; };
const args = process.argv.slice(2);
const argValue = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const expectedMode = String(argValue("--expected-node-env") || "").trim().toLowerCase();
if (os.hostname() !== EXPECTED_HOST) fail(`Wrong host: expected ${EXPECTED_HOST}.`);
if (path.resolve(process.cwd()) !== PROJECT) fail(`Run from ${PROJECT}.`);
const envPath = fs.realpathSync(process.env.YAZHINI_ALPHA_ENV_FILE || path.join(PROJECT, ".env"));
const envStat = fs.statSync(envPath);
if ((envStat.mode & 0o077) !== 0) fail("Protected alpha environment file must not be group/world accessible.");
const dotenv = require("dotenv");
const fileEnv = dotenv.parse(fs.readFileSync(envPath));
for (const [key, value] of Object.entries(fileEnv)) if (process.env[key] === undefined) process.env[key] = value;
const configuredMode = String(fileEnv.NODE_ENV || "").toLowerCase();
if (!["development", "production"].includes(expectedMode) || expectedMode !== configuredMode) fail("Explicitly confirm the NODE_ENV mode that matches the protected alpha environment file.");
if (process.env.NODE_ENV && process.env.NODE_ENV.toLowerCase() !== configuredMode) fail("Inherited NODE_ENV conflicts with the protected alpha environment file.");
let publicUrl;
try { publicUrl = new URL(String(process.env.BACKEND_PUBLIC_URL || "")); } catch { fail("BACKEND_PUBLIC_URL is missing or invalid."); }
if (publicUrl.protocol !== "https:" || publicUrl.hostname !== EXPECTED_API_HOST) fail("The protected environment file is not configured for the alpha API.");
const dbText = String(process.env.RUNTIME_DATABASE_URL || process.env.DATABASE_URL || "");
let dbUrl;
try { dbUrl = new URL(dbText); } catch { fail("The alpha database URL is missing or invalid."); }
const dbName = decodeURIComponent(dbUrl.pathname.replace(/^\//, ""));
if (!/^postgres(?:ql)?:$/.test(dbUrl.protocol) || !dbUrl.hostname || !dbName || /prod(?:uction)?/i.test(`${dbUrl.hostname}/${dbName}`)) fail("The database fingerprint is not safe for an alpha integration test.");
const dbHost = dbUrl.hostname.toLowerCase();
if (args.includes("--show-db-fingerprint")) {
  out(`CONFIRMED_NODE_ENV=${configuredMode}`);
  out(`ALPHA_DB_FINGERPRINT=${dbHost}/${dbName}`);
  process.exit(0);
}
const expectedDbHost = String(argValue("--expected-db-host") || "").trim().toLowerCase();
const expectedDbName = String(argValue("--expected-db-name") || "").trim();
if (!expectedDbHost || !expectedDbName) fail("Supply --expected-db-host and --expected-db-name after independently checking the alpha database fingerprint.");
if (expectedDbHost !== dbHost || expectedDbName !== dbName) fail("Database fingerprint does not match the explicitly confirmed alpha database.");
for (const key of ["YAZHINI_LIVE_CALLS_ENABLED", "YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED", "YAZHINI_OTP_DELIVERY_ENABLED"]) {
  if (String(process.env[key] || "").toLowerCase() === "true") fail(`${key} must be disabled before this test.`);
}
const toolSecret = String(process.env.YAZHINI_TOOL_SHARED_SECRET || "");
if (!toolSecret) fail("The protected alpha tool credential is missing.");
const sessionWebhookToken = String(process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN || "");
if (!sessionWebhookToken) fail("The protected alpha Session Start credential is missing.");
const port = Number(process.env.PORT || 5000);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail("Invalid local API port.");
const apiBase = `http://127.0.0.1:${port}`;
const request = async (route, body, secret = "") => {
  const response = await fetch(`${apiBase}${route}`, {
    method: "POST", headers: { "content-type": "application/json", ...(secret ? { "x-yazhini-tool-secret": secret } : {}) },
    body: JSON.stringify(body), signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
};
const get = async (route, bearer) => {
  const response = await fetch(`${apiBase}${route}`, { headers: { authorization: `Bearer ${bearer}` }, signal: AbortSignal.timeout(12000) });
  return { status: response.status, data: await response.json().catch(() => ({})) };
};
let prisma;
let cleanupFailed = false;
const created = { organization: null, user: null, employee: null, calls: [] };
async function deleteOwned(model, where, label) {
  try {
    await prisma[model].deleteMany({ where });
    const remaining = await prisma[model].count({ where });
    if (remaining !== 0) { cleanupFailed = true; out(`CLEANUP_WARNING=${label};remaining=${remaining}`); }
    else out(`CLEANUP_CHECK=${label};remaining=0`);
  } catch { cleanupFailed = true; out(`CLEANUP_WARNING=${label};verification=failed`); }
}
function requireHttpStatus(toolName, phase, expected, actual) {
  if (actual === expected) return;
  out(formatHttpStatusMismatch(toolName, phase, expected, actual));
  fail(`Unexpected HTTP status for ${toolName} during ${phase}.`);
}

async function main() {
  const randomUUID = crypto.randomUUID;
  const suffix = randomUUID();
  const now = new Date();
  const organizationId = randomUUID();
  const userId = randomUUID();
  const employeeId = randomUUID();
  const orgName = `SYNTHETIC-YAZHINI-TOOLS-${suffix}`;
  const email = `yazhini-tools-${suffix}@invalid.example`;
  const employeeCode = `SYN-YT-${suffix.slice(0, 16)}`;
  const password = `${randomUUID()}${randomUUID()}`;
  const auditMarker = `YAZHINI-TOOLS-${suffix}`;
  const auditStart = new Date(Date.now() - 60000);
  const fakePhone = "+15555550123";
  try {
    const health = await fetch(`${apiBase}/api/health`, { signal: AbortSignal.timeout(5000) });
    if (!health.ok) fail("Alpha API health check failed.");
    prisma = require("../src/config/database");
    const fingerprint = await prisma.$queryRawUnsafe("SELECT current_database() AS name");
    if (fingerprint?.[0]?.name !== dbName) fail("Connected database does not match the confirmed alpha URL.");
    out(`PREFLIGHT=passed;api=${EXPECTED_API_HOST};database=${dbUrl.hostname}/${dbName}`);
    out("SAFETY=live_calls_disabled,context_bridge_disabled,otp_delivery_disabled");

    const unauthed = await request("/api/ai/yazhini/tool-identity-status", { callId: "synthetic-invalid" }, "");
    if (unauthed.status !== 401) fail("Tool credential preflight did not reject an unauthenticated request.");
    created.organization = { id: organizationId, name: orgName };
    await prisma.organization.create({ data: { id: organizationId, name: orgName } });
    const bcrypt = require("bcryptjs");
    created.user = { id: userId, email, organizationId };
    await prisma.user.create({ data: { id: userId, organizationId, email, passwordHash: await bcrypt.hash(password, 10), role: "EMPLOYEE", emailVerifiedAt: now } });
    created.employee = { id: employeeId, organizationId, employeeCode };
    await prisma.employee.create({ data: { id: employeeId, organizationId, userId, employeeCode, firstName: "Synthetic", lastName: "Yazhini", phone: fakePhone } });

    const callId = randomUUID();
    const callIdUnverified = randomUUID();
    const callData = (id, suffixValue) => ({
      id, organizationId, employeeId, initiatedById: userId, purpose: "EMPLOYEE_SUPPORT", status: "IN_PROGRESS",
      employeeConsentAckAt: now, employeeConsentAckBy: userId,
      providerCallSid: `CA-SYN-YT-${suffixValue}-${suffix}`, providerSessionId: `SESSION-SYN-YT-${suffixValue}-${suffix}`,
      providerConversationId: `CONV-SYN-YT-${suffixValue}-${suffix}`,
    });
    created.calls.push({ id: callId, organizationId });
    await prisma.yazhiniCall.create({ data: callData(callId, "VERIFIED") });
    created.calls.push({ id: callIdUnverified, organizationId });
    await prisma.yazhiniCall.create({ data: callData(callIdUnverified, "UNVERIFIED") });

    const startSession = async (id) => {
      const row = await prisma.yazhiniCall.findFirst({ where: { id, organizationId }, select: { providerCallSid: true, providerSessionId: true, providerConversationId: true } });
      // Session Start uses its own Bearer credential, never the tool header.
      const sessionResponse = await fetch(`${apiBase}/api/ai/yazhini/session-start`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${sessionWebhookToken}` },
        body: JSON.stringify({ external_id: row.providerCallSid, session_id: row.providerSessionId, conversation_id: row.providerConversationId }),
        signal: AbortSignal.timeout(12000),
      });
      const data = await sessionResponse.json().catch(() => ({}));
      const constants = data?.response?.data?.session_constants;
      if (sessionResponse.status !== 200 || constants?.clocked_call_id !== id || !constants?.clocked_tool_token) fail("Synthetic Session Start did not return a bound tool credential.");
      return constants;
    };
    const verifiedSession = await startSession(callId);
    const unverifiedSession = await startSession(callIdUnverified);

    const login = await fetch(`${apiBase}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-device-id": auditMarker }, body: JSON.stringify({ email, password, organizationId, client: "mobile" }), signal: AbortSignal.timeout(12000) });
    const loginData = await login.json().catch(() => ({}));
    const employeeToken = loginData?.data?.accessToken;
    if (login.status !== 200 || !employeeToken) fail("Synthetic employee login through the normal authentication route failed.");
    const pending = await get("/api/ai/yazhini/identity/pending", employeeToken);
    if (pending.status !== 200 || !Array.isArray(pending.data?.data) || !pending.data.data.some((row) => row.callId === callId) || !pending.data.data.some((row) => row.callId === callIdUnverified)) fail("Authenticated synthetic employee pending-call list did not return only the expected sessions.");
    const otpRoute = await fetch(`${apiBase}/api/ai/yazhini/identity/${callId}/otp`, { method: "POST", headers: { authorization: `Bearer ${employeeToken}`, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(12000) });
    if (otpRoute.status !== 503) fail("The authenticated app OTP route did not remain disabled in Alpha.");

    // Exercise the same OTP issuance/verification service with a per-run
    // in-memory sender. No SMS provider, real recipient, or env flag is used.
    const yazhiniHr = require("../src/services/yazhini-hr.service");
    const testHashSecret = randomUUID() + randomUUID();
    const fakeConfig = { enabled: true, inputMode: "clocked-app", hashSecret: testHashSecret, apiKey: "synthetic", apiToken: "synthetic", accountSid: "synthetic", region: "com", senderId: "TEST", dltEntityId: "TEST", dltTemplateId: "TEST" };
    let syntheticCode = "";
    await yazhiniHr.requestOtp({ id: userId, organizationId }, callId, { db: prisma, config: fakeConfig, sendOtp: async (phone, code) => { if (phone !== fakePhone) throw new Error("synthetic phone mismatch"); syntheticCode = code; } });
    if (!/^\d{6}$/.test(syntheticCode)) fail("Synthetic OTP stub did not capture the generated in-memory code.");
    const verified = await yazhiniHr.verifyOtp({ id: userId, organizationId }, callId, syntheticCode, { db: prisma, config: { inputMode: "clocked-app", hashSecret: testHashSecret } });
    syntheticCode = "";
    if (!verified.verified) fail("Synthetic OTP service verification failed.");

    const toolCalls = [
      { name: "identity_status", path: "/api/ai/yazhini/tool-identity-status", body: (session) => ({ callId: session.clocked_call_id, toolToken: session.clocked_tool_token }), data: false },
      ...["attendance", "leave_balance", "leave_status", "permission", "overtime", "payroll", "shift_details"].map((action) => ({ name: action, path: "/api/ai/yazhini/tool-data", body: (session) => ({ callId: session.clocked_call_id, toolToken: session.clocked_tool_token, action }), data: true })),
      { name: "hr_ticket", path: "/api/ai/yazhini/tool-ticket", body: (session) => ({ callId: session.clocked_call_id, toolToken: session.clocked_tool_token, subject: "Synthetic Yazhini integration test", description: "Synthetic support ticket created by the Alpha integration test." }), data: true },
      { name: "hr_escalation", path: "/api/ai/yazhini/tool-escalation", body: (session) => ({ callId: session.clocked_call_id, toolToken: session.clocked_tool_token, subject: "Synthetic Yazhini integration test escalation", description: "Synthetic escalation created by the Alpha integration test." }), data: true },
      { name: "outcome_capture", path: "/api/ai/yazhini/tool-outcome", body: (session) => ({ callId: session.clocked_call_id, toolToken: session.clocked_tool_token, outcomeCode: "SYNTHETIC_TEST", employeeResponse: "Synthetic response only." }), data: true },
    ];
    if (toolCalls.length !== 11) fail("The HRMS tool inventory does not contain exactly 11 entries.");
    const unverifiedStatus = await request(toolCalls[0].path, toolCalls[0].body(unverifiedSession));
    const verifiedStatus = await request(toolCalls[0].path, toolCalls[0].body(verifiedSession));
    requireHttpStatus("identity_status", "unverified", 200, unverifiedStatus.status);
    requireHttpStatus("identity_status", "verified", 200, verifiedStatus.status);
    if (unverifiedStatus.data?.data?.verified !== false || verifiedStatus.data?.data?.verified !== true) fail("Identity status did not distinguish synthetic verified and unverified call sessions.");
    out("TOOL=identity_status;unverified=200-denied-state;verified=200-continue");
    for (const tool of toolCalls.slice(1)) {
      const denied = await request(tool.path, tool.body(unverifiedSession));
      requireHttpStatus(tool.name, "unverified", 403, denied.status);
      const accepted = await request(tool.path, tool.body(verifiedSession));
      const expectedStatus = expectedToolStatus(tool.name);
      requireHttpStatus(tool.name, "verified", expectedStatus, accepted.status);
      if (accepted.data?.success !== true) fail(`Verified synthetic call did not pass ${tool.name}.`);
      out(`TOOL=${tool.name};unverified=403;verified=${expectedStatus}`);
    }
    const persisted = await prisma.yazhiniCall.findMany({ where: { id: { in: [callId, callIdUnverified] }, organizationId }, select: { id: true, identityVerifiedAt: true, identityVerifiedUntil: true } });
    if (persisted.length !== 2 || !persisted.find((row) => row.id === callId)?.identityVerifiedAt || persisted.find((row) => row.id === callIdUnverified)?.identityVerifiedAt) fail("Synthetic OTP verification changed an unexpected call session.");
    out("OTP=verified_via_synthetic_in_memory_sender;real_delivery=disabled;verified_call_only=true");
    out("TOOL_TESTS=passed;tools=11;synthetic_sessions=2");
  } finally {
    if (prisma) {
      const auditWhere = created.user && created.organization
        ? { action: "LOGIN", entity: "AUTH", deviceId: auditMarker, createdAt: { gte: auditStart }, organizationId: created.organization.id, userId: created.user.id, entityId: created.user.id }
        : null;
      if (auditWhere) await new Promise((resolve) => setTimeout(resolve, 750));
      for (const item of buildCleanupPlan(created, auditWhere)) {
        if (item.model === "auditLog") {
          let verified = false;
          for (let attempt = 0; attempt < 5; attempt += 1) {
            await prisma.auditLog.deleteMany({ where: item.where }).catch(() => { cleanupFailed = true; });
            await new Promise((resolve) => setTimeout(resolve, 200));
            const count = await prisma.auditLog.count({ where: item.where }).catch(() => null);
            if (count === 0) { verified = true; break; }
            if (count === null) { cleanupFailed = true; break; }
            if (attempt === 4) { cleanupFailed = true; out(`CLEANUP_WARNING=${item.label};remaining=${count}`); }
          }
          if (verified) out(`CLEANUP_CHECK=${item.label};remaining=0`);
        } else {
          await deleteOwned(item.model, item.where, item.label);
        }
      }
      await prisma.$disconnect().catch(() => { cleanupFailed = true; out("CLEANUP_WARNING=database_disconnect"); });
    }
    out(cleanupFailed ? "CLEANUP=failed_review_sanitized_warnings" : "CLEANUP=verified_synthetic_records_removed");
    if (cleanupFailed) process.exitCode = 1;
  }
}

main().catch((error) => {
  const message = typeof error?.safeMessage === "string" ? error.safeMessage : `Unexpected test failure (${String(error?.name || "Error").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48)}).`;
  out(`TEST_FAILED=${message.replace(/[\r\n]/g, " ").slice(0, 240)}`);
  process.exitCode = 1;
});

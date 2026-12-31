#!/usr/bin/env node
"use strict";

// Controlled alpha-only integration test. It creates two short-lived synthetic
// tenants, HR accounts, employees, and calls; exercises the real HTTP routes;
// and deletes only those exact fixture rows in finally.
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { URL } = require("node:url");

const PROJECT = "/var/www/backend_api_attendance_";
const EXPECTED_HOST = "ip-172-31-6-135";
const EXPECTED_PUBLIC_HOST = "api-alpha.goclocked.com";
const print = (message) => process.stdout.write(`${message}\n`);
const fail = (message) => { const error = new Error(message); error.safeTestMessage = message; throw error; };
const args = process.argv.slice(2);
const argValue = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

if (os.hostname() !== EXPECTED_HOST) fail(`Wrong host: expected ${EXPECTED_HOST}.`);
if (path.resolve(process.cwd()) !== PROJECT) fail(`Run from ${PROJECT}.`);
const envPath = process.env.YAZHINI_ALPHA_ENV_FILE || path.join(PROJECT, ".env");
const envFile = fs.realpathSync(envPath);
const envStat = fs.statSync(envFile);
if ((envStat.mode & 0o077) !== 0) throw new Error("Protected alpha environment file must not be group/world accessible.");
const dotenv = require("dotenv");
const fileEnv = dotenv.parse(fs.readFileSync(envFile));
for (const [key, value] of Object.entries(fileEnv)) if (process.env[key] === undefined) process.env[key] = value;
const configuredNodeEnv = String(fileEnv.NODE_ENV || "").trim().toLowerCase();
const expectedNodeEnv = String(argValue("--expected-node-env") || "").trim().toLowerCase();
if (!["development", "production"].includes(expectedNodeEnv)) fail("Explicitly pass --expected-node-env=development or --expected-node-env=production.");
if (configuredNodeEnv !== expectedNodeEnv) fail("Protected environment file NODE_ENV does not match the explicitly confirmed mode.");
const inheritedNodeEnv = String(process.env.NODE_ENV || "").trim().toLowerCase();
if (inheritedNodeEnv && inheritedNodeEnv !== configuredNodeEnv) fail("Inherited NODE_ENV conflicts with the protected alpha environment file.");
let publicUrl;
try { publicUrl = new URL(String(process.env.BACKEND_PUBLIC_URL || "")); } catch { fail("BACKEND_PUBLIC_URL is missing or invalid."); }
if (publicUrl.protocol !== "https:" || publicUrl.hostname !== EXPECTED_PUBLIC_HOST) fail("This process is not configured for the alpha API hostname.");

const databaseUrlText = String(process.env.RUNTIME_DATABASE_URL || process.env.DATABASE_URL || "");
let databaseUrl;
try { databaseUrl = new URL(databaseUrlText); } catch { fail("The alpha database URL is missing or invalid."); }
if (!/^postgres(?:ql)?:$/.test(databaseUrl.protocol)) fail("The configured database is not PostgreSQL.");
const databaseHost = databaseUrl.hostname.toLowerCase();
const databaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
if (!databaseHost || !databaseName || /prod(?:uction)?/i.test(`${databaseHost}/${databaseName}`)) fail("The configured database fingerprint is unsafe for an alpha test.");

if (args.includes("--show-db-fingerprint")) {
  print(`CONFIRMED_NODE_ENV=${configuredNodeEnv}`);
  print(`ALPHA_DB_FINGERPRINT=${databaseHost}/${databaseName}`);
  print(`ALPHA_ENV_FILE=${envFile}`);
  print(`ALPHA_ENV_FILE_MODE=${(envStat.mode & 0o777).toString(8)}`);
  process.exit(0);
}

const expectedDbHost = String(argValue("--expected-db-host") || "").toLowerCase();
const expectedDbName = String(argValue("--expected-db-name") || "");
if (!expectedDbHost || !expectedDbName) fail("Supply --expected-db-host and --expected-db-name after independently checking the alpha database fingerprint.");
if (expectedDbHost !== databaseHost || expectedDbName !== databaseName) fail("Database fingerprint does not match the explicitly confirmed alpha database.");

const flagEnabled = (name) => String(process.env[name] || "").trim().toLowerCase() === "true";
for (const name of ["YAZHINI_LIVE_CALLS_ENABLED", "YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED", "YAZHINI_OTP_DELIVERY_ENABLED"]) {
  if (flagEnabled(name)) fail(`${name} must be disabled for this test.`);
}
const sessionEndToken = String(fileEnv.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN || "");
if (!sessionEndToken) fail("Session End token is absent from the protected environment file.");
if (!String(process.env.ACCESS_TOKEN_SECRET || process.env.JWT_SECRET || "")) fail("No access-token signing key is available for the synthetic HR login test.");

const port = Number(process.env.PORT || 5000);
if (!Number.isInteger(port) || port < 1 || port > 65535) fail("Invalid local API port.");
const apiBase = `http://127.0.0.1:${port}`;
const request = async (url, { method = "GET", body, bearer, extraHeaders = {} } = {}) => {
  const response = await fetch(url, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(bearer ? { authorization: `Bearer ${bearer}` } : {}), ...extraHeaders },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(12000),
  });
  let json;
  try { json = await response.json(); } catch { fail(`Local API returned non-JSON HTTP ${response.status}.`); }
  return { status: response.status, body: json };
};

const created = { orgA: null, orgB: null, userA: null, userB: null, employeeA: null, employeeB: null, callA: null, callB: null };
let prisma;
let cleanupFailed = false;
const deleteOwned = async (model, where, label) => {
  try {
    const deleted = await prisma[model].deleteMany({ where });
    const remaining = await prisma[model].count({ where });
    if (remaining !== 0) {
      cleanupFailed = true;
      print(`CLEANUP_WARNING=${label};remaining=${remaining}`);
    }
    return deleted.count;
  } catch {
    cleanupFailed = true;
    print(`CLEANUP_WARNING=${label};verification=failed`);
    return 0;
  }
};

async function main() {
  const { randomUUID } = crypto;
  const suffix = randomUUID();
  const now = new Date();
  const orgAName = `SYNTHETIC-YAZHINI-END-A-${suffix}`;
  const orgBName = `SYNTHETIC-YAZHINI-END-B-${suffix}`;
  const orgAId = randomUUID(); const orgBId = randomUUID();
  const userAId = randomUUID(); const userBId = randomUUID();
  const employeeAId = randomUUID(); const employeeBId = randomUUID();
  const callAId = randomUUID(); const callBId = randomUUID();
  const emailA = `yazhini-end-a-${suffix}@invalid.example`;
  const emailB = `yazhini-end-b-${suffix}@invalid.example`;
  const employeeCodeA = `SYN-A-${suffix.slice(0, 12)}`;
  const employeeCodeB = `SYN-B-${suffix.slice(0, 12)}`;
  const sidA = `CA-SYN-A-${suffix}`;
  const sidB = `CA-SYN-B-${suffix}`;
  const sessionA = `SESSION-SYN-A-${suffix}`;
  const sessionB = `SESSION-SYN-B-${suffix}`;
  const conversationA = `CONV-SYN-A-${suffix}`;
  const conversationB = `CONV-SYN-B-${suffix}`;
  const auditDeviceMarker = `YAZHINI-SYNTHETIC-${suffix}`;
  const endTime = new Date(Date.now() - 1000).toISOString();
  const report = {
    hr_query_category: "synthetic_attendance_question",
    resolution_status: "synthetic_resolved",
    verification_status: "synthetic_report_only_verified",
    hr_escalation: true,
    conversation_language: "English",
    call_summary: "Synthetic integration test only; no real employee or conversation.",
  };
  let loginAuditWindowStart = null;

  try {
    const health = await request(`${apiBase}/api/health`);
    if (health.status !== 200 || health.body?.success !== true) fail("Local alpha API health check failed.");
    const unauthenticated = await request(`${apiBase}/api/ai/yazhini/session-end`, { method: "POST", body: {} });
    if (unauthenticated.status !== 401) fail("Session End unauthenticated request did not return 401.");

    const configuredDatabaseName = decodeURIComponent(databaseUrl.pathname.replace(/^\//, ""));
    prisma = require("../src/config/database");
    const dbResult = await prisma.$queryRawUnsafe("SELECT current_database() AS name");
    if (dbResult?.[0]?.name !== configuredDatabaseName) fail("Connected database name differs from the confirmed alpha URL.");

    print(`PREFLIGHT=passed; host=${EXPECTED_HOST}; api=${EXPECTED_PUBLIC_HOST}; database=${databaseHost}/${databaseName}`);
    print("SAFETY=live_calls_disabled,context_bridge_disabled,otp_delivery_disabled");

    created.orgA = { id: orgAId, name: orgAName };
    await prisma.organization.create({ data: { id: orgAId, name: orgAName } });
    created.orgB = { id: orgBId, name: orgBName };
    await prisma.organization.create({ data: { id: orgBId, name: orgBName } });

    const bcrypt = require("bcryptjs");
    const passwordA = randomUUID() + randomUUID(); const passwordB = randomUUID() + randomUUID();
    created.userA = { id: userAId, email: emailA, organizationId: orgAId };
    await prisma.user.create({ data: { id: userAId, organizationId: orgAId, email: emailA, passwordHash: await bcrypt.hash(passwordA, 10), role: "HR", emailVerifiedAt: now } });
    created.userB = { id: userBId, email: emailB, organizationId: orgBId };
    await prisma.user.create({ data: { id: userBId, organizationId: orgBId, email: emailB, passwordHash: await bcrypt.hash(passwordB, 10), role: "HR", emailVerifiedAt: now } });
    created.employeeA = { id: employeeAId, organizationId: orgAId, employeeCode: employeeCodeA };
    await prisma.employee.create({ data: { id: employeeAId, organizationId: orgAId, employeeCode: employeeCodeA, firstName: "Synthetic A", lastName: "Test" } });
    created.employeeB = { id: employeeBId, organizationId: orgBId, employeeCode: employeeCodeB };
    await prisma.employee.create({ data: { id: employeeBId, organizationId: orgBId, employeeCode: employeeCodeB, firstName: "Synthetic B", lastName: "Test" } });

    const baseCall = (id, organizationId, employeeId, initiatedById, providerCallSid, providerSessionId, providerConversationId) => ({
      id, organizationId, employeeId, initiatedById, purpose: "EMPLOYEE_SUPPORT", status: "IN_PROGRESS",
      employeeConsentAckAt: now, employeeConsentAckBy: initiatedById,
      providerCallSid, providerSessionId, providerConversationId,
    });
    created.callA = { id: callAId, organizationId: orgAId, providerCallSid: sidA, providerSessionId: sessionA };
    await prisma.yazhiniCall.create({ data: baseCall(callAId, orgAId, employeeAId, userAId, sidA, sessionA, conversationA) });
    created.callB = { id: callBId, organizationId: orgBId, providerCallSid: sidB, providerSessionId: sessionB };
    await prisma.yazhiniCall.create({ data: baseCall(callBId, orgBId, employeeBId, userBId, sidB, sessionB, conversationB) });

    const loginHeaders = { "x-device-id": auditDeviceMarker };
    loginAuditWindowStart = new Date(Date.now() - 60_000);
    const loginA = await request(`${apiBase}/api/auth/login`, { method: "POST", body: { email: emailA, password: passwordA, organizationId: orgAId, client: "web" }, extraHeaders: loginHeaders });
    const loginB = await request(`${apiBase}/api/auth/login`, { method: "POST", body: { email: emailB, password: passwordB, organizationId: orgBId, client: "web" }, extraHeaders: loginHeaders });
    const tokenA = loginA.body?.data?.accessToken; const tokenB = loginB.body?.data?.accessToken;
    if (loginA.status !== 200 || !tokenA || loginB.status !== 200 || !tokenB) fail("Synthetic HR login through the normal authentication route failed.");

    const callback = { session_state: "session_end", external_id: sidA, metadata: { call_sid: sidA }, session_id: sessionA, conversation_id: conversationA, end_time: endTime, structured_outputs: report };
    const accepted = await request(`${apiBase}/api/ai/yazhini/session-end`, { method: "POST", body: callback, bearer: sessionEndToken });
    if (accepted.status !== 200 || accepted.body?.response?.data?.captured !== 6) fail("Mapped Session End callback did not capture all six outputs.");
    print("SESSION_END_VALID=passed; captured=6");

    const duplicate = await request(`${apiBase}/api/ai/yazhini/session-end`, { method: "POST", body: callback, bearer: sessionEndToken });
    if (duplicate.status !== 200 || duplicate.body?.response?.data?.duplicate !== true) fail("Exact duplicate callback was not idempotent.");
    print("SESSION_END_DUPLICATE=passed");

    const conflict = await request(`${apiBase}/api/ai/yazhini/session-end`, { method: "POST", body: { ...callback, structured_outputs: { ...report, resolution_status: "synthetic_conflict" } }, bearer: sessionEndToken });
    if (conflict.status !== 409) fail("Conflicting same-time callback was not rejected with 409.");
    print("SESSION_END_CONFLICT=passed; rejected=409");

    const mismatch = await request(`${apiBase}/api/ai/yazhini/session-end`, { method: "POST", body: { ...callback, external_id: `CA-MISMATCH-${suffix}` }, bearer: sessionEndToken });
    if (mismatch.status !== 400 && mismatch.status !== 404) fail("Mismatched provider identifiers were not rejected.");
    const crossedTenant = await request(`${apiBase}/api/ai/yazhini/session-end`, { method: "POST", body: { ...callback, session_id: sessionB, conversation_id: conversationB }, bearer: sessionEndToken });
    if (crossedTenant.status !== 409 && crossedTenant.status !== 404) fail("Cross-company SID/session mapping was not rejected.");
    print(`IDENTIFIER_ISOLATION=passed; mismatch=${mismatch.status}; cross_company=${crossedTenant.status}`);

    const stored = await prisma.yazhiniCall.findFirst({ where: { id: callAId, organizationId: orgAId, providerCallSid: sidA, providerSessionId: sessionA } });
    if (!stored || stored.hrQueryCategory !== report.hr_query_category || stored.resolutionStatus !== report.resolution_status || stored.reportedVerificationStatus !== report.verification_status || stored.hrEscalation !== true || stored.conversationLanguage !== report.conversation_language || stored.callSummary !== report.call_summary) fail("Stored Session End report values do not match the synthetic outputs.");
    if (stored.identityVerifiedAt !== null || stored.identityVerifiedUntil !== null || stored.identityOtpConsumedAt !== null) fail("Session End altered employee verification state.");

    const historyA = await request(`${apiBase}/api/ai/yazhini/calls`, { bearer: tokenA });
    const historyB = await request(`${apiBase}/api/ai/yazhini/calls`, { bearer: tokenB });
    const rowsA = historyA.body?.data; const rowsB = historyB.body?.data;
    const visibleA = Array.isArray(rowsA) && rowsA.find((row) => row.id === callAId);
    if (historyA.status !== 200 || !visibleA || visibleA.hrQueryCategory !== report.hr_query_category || visibleA.resolutionStatus !== report.resolution_status || visibleA.reportedVerificationStatus !== report.verification_status || visibleA.hrEscalation !== true || visibleA.conversationLanguage !== report.conversation_language || visibleA.callSummary !== report.call_summary) fail("Authorized HR call history did not expose the six synthetic report fields.");
    if (historyB.status !== 200 || !Array.isArray(rowsB) || rowsB.some((row) => row.id === callAId) || !rowsB.some((row) => row.id === callBId)) fail("Company isolation failed in authorized HR call history.");
    print("STORED_REPORT=passed; employee_verification_unchanged=true");
    print("AUTHORIZED_HISTORY=passed; org_A_sees_own_report=true; org_B_cannot_see_org_A_call=true");
  } finally {
    if (prisma) {
      if (created.callA) await deleteOwned("yazhiniCall", { id: created.callA.id, organizationId: created.callA.organizationId, providerCallSid: created.callA.providerCallSid, providerSessionId: created.callA.providerSessionId }, "call A");
      if (created.callB) await deleteOwned("yazhiniCall", { id: created.callB.id, organizationId: created.callB.organizationId, providerCallSid: created.callB.providerCallSid, providerSessionId: created.callB.providerSessionId }, "call B");
      if (created.employeeA) await deleteOwned("employee", { id: created.employeeA.id, organizationId: created.employeeA.organizationId, employeeCode: created.employeeA.employeeCode }, "employee A");
      if (created.employeeB) await deleteOwned("employee", { id: created.employeeB.id, organizationId: created.employeeB.organizationId, employeeCode: created.employeeB.employeeCode }, "employee B");
      // Login auditing is fire-and-forget in the API. Let those two requests
      // settle, then remove only LOGIN/AUTH rows carrying this run's UUID marker
      // and the exact synthetic tenant/user pairs created above. Real audit rows
      // and all unmarked or pre-existing records remain untouched.
      await new Promise((resolve) => setTimeout(resolve, 750));
      const syntheticLoginAuditWhere = {
        action: "LOGIN",
        entity: "AUTH",
        deviceId: auditDeviceMarker,
        ...(loginAuditWindowStart ? { createdAt: { gte: loginAuditWindowStart } } : {}),
        OR: [
          { organizationId: orgAId, userId: userAId, entityId: userAId },
          { organizationId: orgBId, userId: userBId, entityId: userBId },
        ],
      };
      let removedAudits = 0;
      let auditsVerified = false;
      let consecutiveEmptyChecks = 0;
      // Recheck after short settling intervals in case the API's asynchronous
      // audit write completed just after a previous count observed zero.
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const deleted = await prisma.auditLog.deleteMany({ where: syntheticLoginAuditWhere }).catch(() => null);
        if (!deleted) { cleanupFailed = true; break; }
        removedAudits += deleted.count;
        await new Promise((resolve) => setTimeout(resolve, 200));
        const remaining = await prisma.auditLog.count({ where: syntheticLoginAuditWhere }).catch(() => null);
        if (remaining === 0) {
          consecutiveEmptyChecks += 1;
          if (consecutiveEmptyChecks >= 2) { auditsVerified = true; break; }
        } else if (remaining !== null) consecutiveEmptyChecks = 0;
      }
      if (!auditsVerified) {
        cleanupFailed = true;
        print("CLEANUP_WARNING=synthetic_login_audit_records;verification=failed");
      } else if (removedAudits > 2) {
        cleanupFailed = true;
        print("CLEANUP_WARNING=synthetic_login_audit_records;unexpected_count");
      }
      print(`CLEANUP_AUDIT=${auditsVerified ? "verified" : "failed"};synthetic_rows_removed=${removedAudits}`);
      if (created.userA) await deleteOwned("user", { id: created.userA.id, organizationId: created.userA.organizationId, email: created.userA.email }, "user A");
      if (created.userB) await deleteOwned("user", { id: created.userB.id, organizationId: created.userB.organizationId, email: created.userB.email }, "user B");
      if (created.orgA) await deleteOwned("organization", { id: created.orgA.id, name: created.orgA.name }, "organization A");
      if (created.orgB) await deleteOwned("organization", { id: created.orgB.id, name: created.orgB.name }, "organization B");
      try { await prisma.$disconnect(); } catch { cleanupFailed = true; print("CLEANUP_WARNING=database_disconnect;verification=failed"); }
    }
    print(cleanupFailed ? "CLEANUP=failed_check_cleanup_warnings_before_reuse" : "CLEANUP=completed_for_script_owned_synthetic_records");
    if (cleanupFailed) process.exitCode = 1;
  }
}

main().catch((error) => {
  // Avoid printing request bodies, env values, connection strings, or tokens.
  const safeMessage = typeof error?.safeTestMessage === "string" ? error.safeTestMessage : `Unexpected test failure (${String(error?.name || "Error").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 48)}${/^[A-Z0-9_-]+$/.test(String(error?.code || "")) ? `;code=${error.code}` : ""}).`;
  print(`TEST_FAILED=${safeMessage.replace(/[\r\n]/g, " ").slice(0, 300)}`);
  process.exitCode = 1;
});

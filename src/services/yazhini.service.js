const crypto = require("node:crypto");
const prisma = require("../config/database");
const yazhiniHr = require("./yazhini-hr.service");

const PURPOSES = new Set(["MISSING_PUNCH", "LATE_REMINDER", "LEAVE_STATUS", "OVERTIME_REMINDER", "INTERVIEW_SCHEDULING", "EMPLOYEE_SUPPORT"]);
const HR_ROLES = new Set(["HR", "COMPANY_ADMIN", "SUPER_ADMIN"]);
const ALLOWED_STATUSES = new Set(["QUEUED", "INITIATING", "DISPATCH_UNKNOWN", "IN_PROGRESS", "COMPLETED", "FAILED", "NO_ANSWER", "BUSY"]);
const TOOL_TOKEN_TTL_MS = 60 * 60 * 1000;
const providerConfig = () => ({
  apiKey: String(process.env.EXOTEL_API_KEY || "").trim(),
  apiToken: String(process.env.EXOTEL_API_TOKEN || "").trim(),
  accountSid: String(process.env.EXOTEL_ACCOUNT_SID || "").trim(),
  region: String(process.env.EXOTEL_REGION || "in").trim().toLowerCase(),
  mode: String(process.env.YAZHINI_EXOTEL_MODE || "").trim().toLowerCase(),
  callerId: String(process.env.EXOTEL_CALLER_ID || "").trim(),
  streamUrl: String(process.env.YAZHINI_AGENT_STREAM_URL || "").trim(),
  flowUrl: String(process.env.YAZHINI_EXOTEL_FLOW_URL || "").trim(),
  callContextBridgeVerified: String(process.env.YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED || "").toLowerCase() === "true",
  sessionWebhookToken: String(process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN || "").trim(),
  toolSharedSecret: String(process.env.YAZHINI_TOOL_SHARED_SECRET || "").trim(),
  callbackUrl: String(process.env.YAZHINI_EXOTEL_STATUS_CALLBACK_URL || "").trim(),
  callbackToken: String(process.env.YAZHINI_EXOTEL_CALLBACK_TOKEN || "").trim(),
  enabled: String(process.env.YAZHINI_LIVE_CALLS_ENABLED || "").toLowerCase() === "true",
});

let providerOverride;
const setProviderForTests = (provider) => { providerOverride = provider; };
const resetProviderForTests = () => { providerOverride = undefined; };

function getStatus() {
  const config = providerConfig();
  const mode = ["agentstream", "voice-agent-flow"].includes(config.mode) ? config.mode : "unselected";
  const missing = [
    ["EXOTEL_API_KEY", config.apiKey], ["EXOTEL_API_TOKEN", config.apiToken],
    ["EXOTEL_ACCOUNT_SID", config.accountSid], ["EXOTEL_CALLER_ID", config.callerId],
    ["YAZHINI_EXOTEL_MODE", mode === "voice-agent-flow" ? mode : ""],
    ...(mode === "agentstream" ? [["YAZHINI_AGENT_STREAM_URL", config.streamUrl]] : []),
    ...(mode === "voice-agent-flow" ? [["YAZHINI_EXOTEL_FLOW_URL", config.flowUrl]] : []),
    ...(mode !== "unselected" ? [["YAZHINI_EXOTEL_CALL_CONTEXT_BRIDGE_VERIFIED", config.callContextBridgeVerified ? "true" : ""]] : []),
    ["YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN", config.sessionWebhookToken],
    ["YAZHINI_TOOL_SHARED_SECRET", config.toolSharedSecret],
  ].filter(([, value]) => !value).map(([name]) => name);
  const callbackMissing = [
    ["YAZHINI_EXOTEL_STATUS_CALLBACK_URL", config.callbackUrl],
    ["YAZHINI_EXOTEL_CALLBACK_TOKEN", process.env.YAZHINI_EXOTEL_CALLBACK_TOKEN],
  ].filter(([, value]) => !value).map(([name]) => name);
  const otp = yazhiniHr.otpConfig();
  const otpMissing = [
    ["YAZHINI_OTP_DELIVERY_ENABLED", otp.enabled],
    ["YAZHINI_OTP_INPUT_MODE=clocked-app", otp.inputMode === "clocked-app"],
    ["EXOTEL_ACCOUNT_SID", otp.accountSid],
    ["EXOTEL_SMS_SENDER_ID", otp.senderId],
    ["EXOTEL_DLT_ENTITY_ID", otp.dltEntityId],
    ["EXOTEL_DLT_TEMPLATE_ID", otp.dltTemplateId],
    ["YAZHINI_OTP_HASH_SECRET", otp.hashSecret],
  ].filter(([, value]) => !value).map(([name]) => name);
  return {
    agent: "Clocked",
    provider: "Exotel",
    telephony: mode === "voice-agent-flow" ? "Exotel Voice Agents via App Bazaar flow" : mode === "agentstream" ? "Exotel Connect Voice AI / AgentStream" : "Exotel (mode not selected)",
    integrationMode: mode,
    configured: missing.length === 0,
    liveCallsEnabled: config.enabled,
    canInitiate: config.enabled && missing.length === 0,
    missing,
    statusCallbacksConfigured: callbackMissing.length === 0,
    callbackMissing,
    identityVerification: {
      provider: "Exotel SMS",
      inputMode: otp.inputMode || "unselected",
      configured: yazhiniHr.otpDeliveryReady(otp),
      enabled: otp.enabled,
      missing: otpMissing,
    },
    recurringCallsEnabled: false,
    recordingEnabled: false,
    supportedPurposes: [...PURPOSES],
  };
}

function assertHr(user) {
  if (!user?.organizationId || !user?.id || !HR_ROLES.has(user.role)) {
    const error = new Error("Only HR and company administrators can manage Yazhini calls.");
    error.statusCode = 403;
    throw error;
  }
}

// Pure data helpers for initiation and dispatch. They take values only, call
// nothing supplied by the caller and perform no I/O.
function buildEmployeeQuery(organizationId, employeeId) {
  return {
    where: { id: employeeId, organizationId, status: "ACTIVE", deletedAt: null, phone: { not: null } },
    select: { id: true, firstName: true, lastName: true, phone: true, shift: { select: { startTime: true } } },
  };
}

function buildCallRecord(user, employeeId, purpose, now) {
  return {
    organizationId: user.organizationId, employeeId, initiatedById: user.id,
    purpose, status: "INITIATING", employeeConsentAckAt: now, employeeConsentAckBy: user.id,
  };
}

function buildDialedCallUpdate(result, now) {
  return {
    status: normalizeExotelStatus(result?.Call?.Status) || "IN_PROGRESS",
    providerCallSid: result?.Call?.Sid || undefined,
    startedAt: result?.Call?.Status === "in-progress" ? now : undefined,
  };
}

async function initiateCall(user, input, deps = {}) {
  assertHr(user);
  if (!PURPOSES.has(input?.purpose)) {
    const error = new Error("Choose a supported Yazhini call purpose."); error.statusCode = 400; throw error;
  }
  if (input?.employeeConsentAcknowledged !== true) {
    const error = new Error("Confirm that the employee has agreed to this individual call."); error.statusCode = 400; throw error;
  }
  const cfg = providerConfig();
  const dispatchRequestId = String(input?.dispatchRequestId || "").trim();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(dispatchRequestId)) {
    const error = new Error("A valid call request ID is required."); error.statusCode = 400; error.code = "YAZHINI_DISPATCH_REQUEST_ID_REQUIRED"; throw error;
  }
  if (!cfg.enabled) {
    const error = new Error("Yazhini live calls are disabled by the server operator."); error.statusCode = 503; error.code = "YAZHINI_LIVE_CALLS_DISABLED"; throw error;
  }
  const modeMissing = cfg.mode !== "voice-agent-flow" || !cfg.flowUrl || !cfg.callContextBridgeVerified;
  if (!cfg.apiKey || !cfg.apiToken || !cfg.accountSid || !cfg.callerId || !cfg.sessionWebhookToken || !cfg.toolSharedSecret || modeMissing) {
    const error = new Error("Yazhini provider configuration is incomplete."); error.statusCode = 503; error.code = "YAZHINI_PROVIDER_NOT_CONFIGURED"; throw error;
  }

  const db = deps.db || prisma;
  const existing = await db.yazhiniCall.findFirst({ where: { organizationId: user.organizationId, dispatchRequestId } });
  if (existing) {
    if (existing.employeeId !== input.employeeId || existing.purpose !== input.purpose || existing.initiatedById !== user.id) {
      const conflict = new Error("This call request ID belongs to a different request."); conflict.statusCode = 409; conflict.code = "YAZHINI_DISPATCH_REQUEST_CONFLICT"; throw conflict;
    }
    return existing;
  }
  const employee = await db.employee.findFirst(buildEmployeeQuery(user.organizationId, input.employeeId));
  if (!employee) {
    const error = new Error("Employee not found in this workspace or no phone number is available."); error.statusCode = 404; throw error;
  }
  const org = await db.organization.findFirst({ where: { id: user.organizationId }, select: { name: true } });
  if (!org) { const error = new Error("Workspace not found."); error.statusCode = 404; throw error; }

  let call;
  try {
    call = await db.yazhiniCall.create({ data: { ...buildCallRecord(user, employee.id, input.purpose, new Date()), dispatchRequestId } });
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    const duplicate = await db.yazhiniCall.findFirst({ where: { organizationId: user.organizationId, dispatchRequestId } });
    if (duplicate) {
      if (duplicate.employeeId !== input.employeeId || duplicate.purpose !== input.purpose || duplicate.initiatedById !== user.id) {
        const conflict = new Error("This call request ID belongs to a different request."); conflict.statusCode = 409; conflict.code = "YAZHINI_DISPATCH_REQUEST_CONFLICT"; throw conflict;
      }
      return duplicate;
    }
    const conflict = new Error("This call request ID is already in use."); conflict.statusCode = 409; conflict.code = "YAZHINI_DISPATCH_REQUEST_CONFLICT"; throw conflict;
  }
  let result;
  try {
    const client = deps.provider || providerOverride || createExotelProvider(cfg);
    result = await client.outboundCall({
      to: employee.phone, callId: call.id,
      customField: `yazhini:${call.id}`,
    });
  } catch (error) {
    const definitelyRejected = error?.dispatchOutcome === "rejected";
    const updated = await db.yazhiniCall.updateMany({
      where: { id: call.id, status: { in: ["INITIATING", "QUEUED"] }, providerCallSid: null },
      data: definitelyRejected
        ? { status: "FAILED", endedAt: new Date(), outcomeCode: "PROVIDER_REJECTED" }
        : { status: "DISPATCH_UNKNOWN", outcomeCode: "DISPATCH_RESULT_UNKNOWN" },
    });
    if (updated.count !== 1) {
      const current = await db.yazhiniCall.findFirst({ where: { id: call.id } });
      if (current?.providerCallSid && ALLOWED_STATUSES.has(current.status)) return current;
    }
    throw error;
  }
  const providerCallSid = String(result?.Call?.Sid || "");
  if (!providerCallSid || providerCallSid.length > 128) {
    const error = new Error("Exotel call result could not be confirmed.");
    error.statusCode = 502;
    error.expose = true;
    error.dispatchOutcome = "unknown";
    const markedUnknown = await db.yazhiniCall.updateMany({ where: { id: call.id, status: { in: ["INITIATING", "QUEUED"] }, providerCallSid: null }, data: { status: "DISPATCH_UNKNOWN", outcomeCode: "DISPATCH_RESULT_UNKNOWN" } });
    if (markedUnknown.count !== 1) {
      const current = await db.yazhiniCall.findFirst({ where: { id: call.id } });
      if (current?.providerCallSid && ALLOWED_STATUSES.has(current.status)) return current;
    }
    throw error;
  }
  const update = buildDialedCallUpdate(result, new Date());
  const committed = await db.yazhiniCall.updateMany({
    where: { id: call.id, status: { in: ["INITIATING", "QUEUED"] }, OR: [{ providerCallSid: null }, { providerCallSid }] },
    data: update,
  });
  if (committed.count !== 1) {
    // Session Start or a status callback may have won the race and attached this SID.
    await db.yazhiniCall.updateMany({
      where: { id: call.id, status: "IN_PROGRESS", OR: [{ providerCallSid: null }, { providerCallSid }] },
      data: { providerCallSid },
    });
  }
  const current = await db.yazhiniCall.findFirst({ where: { id: call.id } });
  if (current?.providerCallSid === providerCallSid && ALLOWED_STATUSES.has(current.status)) return current;
  const conflict = new Error("Exotel returned a call that could not be bound to this Clocked request.");
  conflict.statusCode = 502;
  conflict.code = "YAZHINI_PROVIDER_CALL_BINDING_CONFLICT";
  conflict.expose = true;
  throw conflict;
}

function createToolToken(callId, now = Date.now(), secret = process.env.YAZHINI_TOOL_SHARED_SECRET) {
  const key = String(secret || "");
  if (!key || !callId || String(callId).length > 64) throw new Error("Yazhini tool token signing is unavailable.");
  const expiresAt = Math.floor((now + TOOL_TOKEN_TTL_MS) / 1000);
  const payload = `v1.${callId}.${expiresAt}`;
  const signature = crypto.createHmac("sha256", key).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

function verifyToolToken(token, callId, now = Date.now(), secret = process.env.YAZHINI_TOOL_SHARED_SECRET) {
  const key = String(secret || "");
  const match = /^v1\.([A-Za-z0-9_-]{1,64})\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ""));
  if (!key || !match || match[1] !== String(callId || "")) return false;
  const expiresAt = Number(match[2]) * 1000;
  if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + TOOL_TOKEN_TTL_MS + 1000) return false;
  const payload = `v1.${match[1]}.${match[2]}`;
  const expected = Buffer.from(crypto.createHmac("sha256", key).update(payload).digest("base64url"));
  const actual = Buffer.from(match[3]);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function verifyToolCredential(callId, credential, now = Date.now()) {
  const header = typeof credential === "string" ? credential : credential?.header;
  const token = typeof credential === "object" ? credential?.token : undefined;
  return verifyToolToken(token, callId, now) || verifySharedToolSecret(header);
}

function verifySharedToolSecret(presentedSecret) {
  const expected = String(process.env.YAZHINI_TOOL_SHARED_SECRET || "");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(presentedSecret || ""));
  return Boolean(expected && a.length === b.length && crypto.timingSafeEqual(a, b));
}

function buildExotelRequest({ apiKey, apiToken, accountSid, region = "in", mode = "agentstream", callerId, streamUrl, flowUrl, callbackUrl, callbackToken }, { to, callId, customField }) {
  const host = region === "sg" || region === "com" ? "https://api.exotel.com" : "https://api.in.exotel.com";
  const form = new URLSearchParams({ From: to, CallerId: callerId, Record: "false" });
  if (callbackUrl && callbackToken) {
    const callback = new URL(callbackUrl);
    if (callback.protocol !== "https:") throw new Error("Exotel status callback URL must use HTTPS.");
    callback.searchParams.set("token", callbackToken);
    // The row ID supports authenticated terminal-callback recovery. Flow-mode
    // live binding uses the separate pre-Voicebot Passthru endpoint below.
    if (callId) callback.searchParams.set("clocked_call_id", callId);
    form.set("StatusCallback", callback.toString());
  }
  if (mode === "agentstream") {
    if (!/^wss:\/\//i.test(streamUrl || "") || streamUrl.length > 600) throw new Error("Exotel AgentStream URL must be a public wss:// URL (max 600 characters).");
    form.set("StreamUrl", streamUrl);
    form.set("StreamType", "bidirectional");
    if (customField || callId) form.set("CustomField", customField || `yazhini:${callId}`);
    if (callbackUrl && callbackToken) {
      form.append("StatusCallbackEvents[]", "answered");
      form.append("StatusCallbackEvents[]", "terminal");
    }
  } else if (mode === "voice-agent-flow") {
    const flow = new URL(flowUrl);
    if (!["my.exotel.com", "my.in.exotel.com"].includes(flow.hostname) || !/^https?:$/.test(flow.protocol) || !/\/exoml\/start_voice\//i.test(flow.pathname)) throw new Error("Exotel Voice Agents mode requires a valid Exotel App Bazaar flow URL.");
    form.set("Url", flow.toString());
    // Flow-mode CustomField is only available to a Passthru applet, not the agent's tool input.
    if (customField || callId) form.set("CustomField", customField || `yazhini:${callId}`);
  } else {
    throw new Error("Choose an explicit Exotel integration mode.");
  }
  return {
    url: `${host}/v1/Accounts/${encodeURIComponent(accountSid)}/Calls/connect.json`,
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${apiKey}:${apiToken}`).toString("base64")}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  };
}

function readExotelResponse(ok, payload) {
  if (!ok || !payload?.Call?.Sid) {
    const error = new Error("Exotel could not start the call.");
    error.statusCode = 502;
    error.expose = true;
    throw error;
  }
  return payload;
}

function createExotelProvider(config) {
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") throw new Error("Fetch is unavailable for the Exotel provider.");
  return {
    async outboundCall({ to, callId, customField }) {
      if (!config.enabled || config.mode !== "voice-agent-flow" || !config.flowUrl || !config.apiKey || !config.apiToken || !config.accountSid || !config.callerId || !config.callContextBridgeVerified || !config.sessionWebhookToken || !config.toolSharedSecret) {
        const error = new Error("Yazhini provider configuration is incomplete.");
        error.statusCode = 503;
        error.code = "YAZHINI_PROVIDER_NOT_CONFIGURED";
        throw error;
      }
      let request;
      try { request = buildExotelRequest(config, { to, callId, customField }); }
      catch (error) { error.dispatchOutcome = "rejected"; throw error; }
      const { url, ...init } = request;
      let response;
      try {
        response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15000) });
      } catch (error) {
        error.dispatchOutcome = "unknown";
        throw error;
      }
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        const error = new Error("Exotel could not start the call.");
        error.statusCode = 502;
        error.expose = true;
        error.dispatchOutcome = response.status >= 500 ? "unknown" : "rejected";
        throw error;
      }
      if (!payload?.Call?.Sid) {
        const error = new Error("Exotel call result could not be confirmed.");
        error.statusCode = 502;
        error.expose = true;
        error.dispatchOutcome = "unknown";
        throw error;
      }
      return payload;
    },
  };
}

function normalizeExotelStatus(status) {
  return ({ queued: "QUEUED", "in-progress": "IN_PROGRESS", completed: "COMPLETED", failed: "FAILED", busy: "BUSY", "no-answer": "NO_ANSWER", canceled: "FAILED" })[String(status || "").toLowerCase()];
}

async function listCalls(user, { limit = 100 } = {}, db = prisma) {
  assertHr(user);
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 100));
  try {
    return await db.yazhiniCall.findMany({
      where: { organizationId: user.organizationId },
      orderBy: { createdAt: "desc" }, take: safeLimit,
      select: { id: true, employeeId: true, purpose: true, status: true, outcomeCode: true, capturedReason: true, hrQueryCategory: true, resolutionStatus: true, reportedVerificationStatus: true, hrEscalation: true, conversationLanguage: true, callSummary: true, startedAt: true, endedAt: true, createdAt: true, updatedAt: true, employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
    });
  } catch (error) {
    if (error?.code === "P2021") {
      const migrationError = new Error("Yazhini call-history migration is not applied on this database.");
      migrationError.statusCode = 503;
      migrationError.code = "YAZHINI_MIGRATION_REQUIRED";
      migrationError.expose = true;
      throw migrationError;
    }
    throw error;
  }
}

async function listEligibleEmployees(user, db = prisma) {
  assertHr(user);
  return db.employee.findMany({
    where: { organizationId: user.organizationId, status: "ACTIVE", deletedAt: null, phone: { not: null } },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }], take: 500,
    select: { id: true, firstName: true, lastName: true, employeeCode: true, branch: { select: { id: true, name: true } }, department: { select: { id: true, name: true } } },
  });
}

function verifyExotelCallbackToken(presented, expected = process.env.YAZHINI_EXOTEL_CALLBACK_TOKEN) {
  const a = Buffer.from(String(expected || "")); const b = Buffer.from(String(presented || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyExotelSessionWebhookToken(presented, expected = process.env.YAZHINI_EXOTEL_SESSION_WEBHOOK_TOKEN) {
  const a = Buffer.from(String(expected || ""));
  const b = Buffer.from(String(presented || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function verifyExotelSessionEndWebhookToken(presented, expected = process.env.YAZHINI_EXOTEL_SESSION_END_WEBHOOK_TOKEN) {
  const a = Buffer.from(String(expected || ""));
  const b = Buffer.from(String(presented || ""));
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

const SESSION_END_OUTPUTS = new Set(["hr_query_category", "resolution_status", "verification_status", "hr_escalation", "conversation_language", "call_summary"]);
function sessionEndError(statusCode, message, reasonCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  error.sessionEndReasonCode = reasonCode;
  return error;
}
function safeOutputText(value, maxLength) {
  if (typeof value !== "string") return undefined;
  const safe = value.normalize("NFKC").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/<[^>]*>/g, " ")
    .replace(/\bBearer\s+\S+/gi, "[redacted]").replace(/\b(?:password|passcode|otp|token|secret|api[_ -]?key)\s*[:=]?\s*\S+/gi, "[redacted]")
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[redacted email]").replace(/\+?\b\d[\d\s().-]{7,}\d\b/g, "[redacted number]")
    .replace(/\s+/g, " ").trim().slice(0, maxLength);
  return safe || undefined;
}

function structuredOutputs(event) {
  let source = event?.structured_outputs;
  if (source === undefined && Array.isArray(event?.events)) {
    const item = event.events.find((entry) => entry?.event_type === "structured_outputs");
    source = item?.event_data?.structured_outputs ?? item?.event_data;
  }
  if (Array.isArray(source)) source = Object.fromEntries(source.filter((item) => item && typeof item.name === "string").map((item) => [item.name, item.value]));
  if (!source || typeof source !== "object" || Array.isArray(source)) return {};
  const result = {};
  const names = { hr_query_category: "hrQueryCategory", resolution_status: "resolutionStatus", verification_status: "reportedVerificationStatus", conversation_language: "conversationLanguage", call_summary: "callSummary" };
  for (const name of SESSION_END_OUTPUTS) {
    if (!Object.hasOwn(source, name)) continue;
    const value = source[name];
    if (name === "hr_escalation") {
      if (typeof value === "boolean") result.hrEscalation = value;
      else if (value === "true" || value === "false") result.hrEscalation = value === "true";
    } else {
      const text = safeOutputText(value, name === "call_summary" ? 1000 : (name === "conversation_language" ? 40 : 80));
      if (text !== undefined) result[names[name]] = text;
    }
  }
  return result;
}

async function captureExotelSessionEnd(event, presentedToken, db = prisma, now = new Date()) {
  if (!verifyExotelSessionEndWebhookToken(presentedToken)) throw sessionEndError(401, "Invalid Exotel Session End credentials.", "AUTHENTICATION_FAILED");
  const callSid = String(event?.external_id || event?.metadata?.call_sid || "").trim();
  const metadataSid = String(event?.metadata?.call_sid || "").trim();
  const sessionId = String(event?.session_id || "").trim();
  const conversationId = String(event?.conversation_id || "").trim();
  if (event?.session_state !== "session_end") throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "SESSION_STATE_NOT_SESSION_END");
  if (!callSid) throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "CALL_SID_MISSING");
  if (callSid.length > 128) throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "CALL_SID_TOO_LONG");
  if (!sessionId) throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "SESSION_ID_MISSING");
  if (sessionId.length > 128) throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "SESSION_ID_TOO_LONG");
  if (metadataSid && metadataSid !== callSid) throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "METADATA_CALL_SID_MISMATCH");
  if (conversationId && conversationId.length > 128) throw sessionEndError(400, "Invalid or uncorrelated Exotel Session End event.", "CONVERSATION_ID_TOO_LONG");
  const matches = await db.yazhiniCall.findMany({
    where: { OR: [{ providerCallSid: callSid }, { providerSessionId: sessionId }] },
    select: { id: true, organizationId: true, providerCallSid: true, providerSessionId: true, providerConversationId: true, sessionEndEventAt: true, sessionEndFingerprint: true }, take: 3,
  });
  if (matches.length !== 1 || matches[0].providerCallSid !== callSid || matches[0].providerSessionId !== sessionId || (conversationId && matches[0].providerConversationId !== conversationId)) {
    const ambiguous = matches.length > 1;
    throw sessionEndError(ambiguous ? 409 : 404, "Exotel Session End does not match one authorized Clocked call.", ambiguous ? "CALL_MAPPING_AMBIGUOUS" : matches.length === 0 ? "CALL_MAPPING_NOT_FOUND" : "CALL_MAPPING_IDENTIFIER_MISMATCH");
  }
  const call = matches[0];
  const eventAt = event?.end_time ? new Date(event.end_time) : new Date(now);
  if (!Number.isFinite(eventAt.getTime())) throw sessionEndError(400, "Invalid Exotel Session End timestamp.", "END_TIME_INVALID");
  const outputs = structuredOutputs(event);
  const fingerprint = crypto.createHash("sha256").update(JSON.stringify({ callSid, sessionId, conversationId, eventAt: eventAt.toISOString(), outputs })).digest("hex");
  if (call.sessionEndEventAt && (!event?.end_time || new Date(call.sessionEndEventAt).getTime() >= eventAt.getTime())) {
    if (event?.end_time && new Date(call.sessionEndEventAt).getTime() === eventAt.getTime() && call.sessionEndFingerprint && call.sessionEndFingerprint !== fingerprint) throw sessionEndError(409, "Conflicting Exotel Session End event.", "DUPLICATE_EVENT_CONFLICT");
    return { accepted: true, duplicate: true };
  }
  const updated = await db.yazhiniCall.updateMany({
    where: { id: call.id, organizationId: call.organizationId, providerCallSid: callSid, providerSessionId: sessionId, ...(conversationId ? { providerConversationId: conversationId } : {}), OR: [{ sessionEndEventAt: null }, { sessionEndEventAt: { lt: eventAt } }] },
    data: { status: "COMPLETED", endedAt: eventAt, sessionEndEventAt: eventAt, sessionEndFingerprint: fingerprint, ...outputs },
  });
  if (updated.count !== 1) {
    const latest = await db.yazhiniCall.findFirst({ where: { id: call.id }, select: { sessionEndEventAt: true } });
    if (latest?.sessionEndEventAt && new Date(latest.sessionEndEventAt) >= eventAt) return { accepted: true, duplicate: true };
    throw sessionEndError(409, "Exotel Session End update could not be applied safely.", "SESSION_END_UPDATE_CONFLICT");
  }
  return { accepted: true, duplicate: false, captured: Object.keys(outputs).length };
}

async function createExotelSessionStartResponse(event, presentedToken, db = prisma, options = {}) {
  if (!verifyExotelSessionWebhookToken(presentedToken)) {
    const error = new Error("Invalid Exotel session webhook credentials.");
    error.statusCode = 401;
    throw error;
  }

  const callSid = String(event?.external_id || event?.metadata?.call_sid || "").trim();
  if (!callSid || callSid.length > 128) {
    return { call_action: { type: "end", announcement: "This Clocked support call is unavailable right now." } };
  }

  // The provider can begin the flow before our outbound HTTP response handler
  // persists the SID. Poll briefly inside Exotel's Session Start deadline.
  const attempts = Number.isInteger(options.attempts) ? Math.max(1, Math.min(20, options.attempts)) : 8;
  const delayMs = Number.isInteger(options.delayMs) ? Math.max(0, Math.min(200, options.delayMs)) : 75;
  let call = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    call = await db.yazhiniCall.findFirst({
      where: { providerCallSid: callSid, status: { in: ["INITIATING", "QUEUED", "IN_PROGRESS"] } },
      select: { id: true },
    });
    if (call) break;
    if (attempt + 1 < attempts && delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  if (!call) {
    return { call_action: { type: "end", announcement: "This Clocked support call is unavailable right now." } };
  }

  const update = await db.yazhiniCall.updateMany({
    where: { id: call.id, status: { in: ["INITIATING", "QUEUED", "IN_PROGRESS"] }, OR: [{ providerCallSid: null }, { providerCallSid: callSid }] },
    data: {
      status: "IN_PROGRESS",
      providerCallSid: callSid,
      startedAt: new Date(),
      ...(event?.session_id ? { providerSessionId: String(event.session_id).slice(0, 128) } : {}),
      ...(event?.conversation_id ? { providerConversationId: String(event.conversation_id).slice(0, 128) } : {}),
    },
  });
  if (update.count !== 1) {
    return { call_action: { type: "end", announcement: "This Clocked support call is unavailable right now." } };
  }

  return { session_constants: { clocked_call_id: call.id, clocked_tool_token: createToolToken(call.id) } };
}

async function processExotelStatus(event, db = prisma, clockedCallId = null) {
  const sid = String(event?.CallSid || event?.Sid || "");
  const status = normalizeExotelStatus(event?.Status || event?.EventType);
  if (!sid || !status) return { accepted: false };
  const terminal = ["COMPLETED", "FAILED", "NO_ANSWER", "BUSY"].includes(status);
  const rawTimestamp = event?.DateUpdated || event?.EndTime || event?.StartTime;
  const timestampText = String(rawTimestamp || "");
  const eventAt = rawTimestamp ? new Date(timestampText.includes("T") ? timestampText : `${timestampText.replace(" ", "T")}Z`) : new Date();
  if (!Number.isFinite(eventAt.getTime())) return { accepted: false };
  const allowedStatuses = status === "IN_PROGRESS"
    ? ["INITIATING", "QUEUED", "IN_PROGRESS", ...(clockedCallId ? ["DISPATCH_UNKNOWN"] : [])]
    : terminal ? ["INITIATING", "QUEUED", "IN_PROGRESS", "DISPATCH_UNKNOWN"] : ["INITIATING", "QUEUED"];
  const update = { status, ...(status === "IN_PROGRESS" ? { startedAt: eventAt } : {}), ...(terminal ? { endedAt: eventAt } : {}) };
  const correlation = clockedCallId
    ? { id: String(clockedCallId), AND: [{ OR: [{ providerCallSid: null }, { providerCallSid: sid }] }] }
    : { providerCallSid: sid };
  const result = await db.yazhiniCall.updateMany({
    where: {
      ...correlation,
      status: { in: allowedStatuses },
      ...(terminal ? { sessionEndEventAt: null, OR: [{ endedAt: null }, { endedAt: { lt: eventAt } }] } : {}),
      ...(status === "IN_PROGRESS" ? { OR: [{ startedAt: null }, { startedAt: { lte: eventAt } }] } : {}),
    },
    data: { ...update, ...(clockedCallId ? { providerCallSid: sid } : {}) },
  });
  return { accepted: result.count === 1 };
}

// A Flow Passthru placed before the Voicebot applet receives both the CallSid
// and the original CustomField after answer. That is the supported live-call
// bridge when Connect-to-Flow does not forward CustomField to Session Start.
async function processExotelPassthru(event, presentedToken, db = prisma) {
  if (!verifyExotelCallbackToken(presentedToken)) {
    const error = new Error("Invalid Exotel callback credentials.");
    error.statusCode = 401;
    throw error;
  }
  const callSid = String(event?.CallSid || "").trim();
  const customField = String(event?.CustomField || "").trim();
  const match = /^yazhini:([A-Za-z0-9_-]{1,64})$/.exec(customField);
  if (!callSid || callSid.length > 128 || !match) {
    const error = new Error("Invalid Exotel Passthru call reference.");
    error.statusCode = 400;
    throw error;
  }
  const callId = match[1];
  const result = await db.yazhiniCall.updateMany({
    where: {
      id: callId,
      status: { in: ["INITIATING", "QUEUED", "DISPATCH_UNKNOWN", "IN_PROGRESS"] },
      AND: [{ OR: [{ providerCallSid: null }, { providerCallSid: callSid }] }],
    },
    data: { providerCallSid: callSid, status: "IN_PROGRESS", startedAt: new Date() },
  });
  return { accepted: result.count === 1 };
}

// Tool requests need the Exotel-configured shared secret and the internal call
// ID supplied by the authenticated Session Start response above.
async function captureToolOutcome(input, presentedSecret, db = prisma) {
  const callId = String(input?.callId || "");
  if (!verifyToolCredential(callId, presentedSecret)) { const error = new Error("Invalid Yazhini tool credentials."); error.statusCode = 401; throw error; }
  const outcomeCode = String(input?.outcomeCode || "").trim().toUpperCase();
  const rawResponse = typeof input?.missingPunchReason === "string" ? input.missingPunchReason : input?.employeeResponse;
  const reason = typeof rawResponse === "string" ? rawResponse.trim() : "";
  if (!callId || callId.length > 64 || !/^[A-Z0-9_]{2,40}$/.test(outcomeCode) || reason.length > 500) {
    const error = new Error("Invalid call outcome."); error.statusCode = 400; throw error;
  }
  await yazhiniHr.getVerifiedCall(callId, presentedSecret, db);
  const result = await db.yazhiniCall.updateMany({
    where: { id: callId, purpose: { in: [...PURPOSES] }, status: { in: ["INITIATING", "IN_PROGRESS"] } },
    data: { outcomeCode, ...(reason ? { capturedReason: reason } : {}) },
  });
  return { accepted: result.count === 1 };
}

async function getCallContext(input, presentedSecret, db = prisma) {
  const callId = String(input?.callId || "");
  if (!verifyToolCredential(callId, presentedSecret)) { const error = new Error("Invalid Yazhini tool credentials."); error.statusCode = 401; throw error; }
  if (!callId || callId.length > 64) { const error = new Error("Invalid call reference."); error.statusCode = 400; throw error; }
  const call = await yazhiniHr.getVerifiedCall(callId, presentedSecret, db);
  const result = { available: true, purpose: call.purpose, employeeName: [call.employee.firstName, call.employee.lastName].filter(Boolean).join(" ") };
  if (["MISSING_PUNCH", "LATE_REMINDER"].includes(call.purpose)) result.shiftStart = call.employee.shift?.startTime || null;
  if (call.purpose === "LEAVE_STATUS") {
    const rows = await db.leaveRequest.findMany({ where: { organizationId: call.organizationId, employeeId: call.employeeId }, orderBy: { createdAt: "desc" }, take: 5, select: { status: true, startDate: true, endDate: true, totalDays: true, leaveType: { select: { name: true } } } });
    result.leaveRequests = rows.map((row) => ({ status: row.status, startDate: row.startDate, endDate: row.endDate, days: row.totalDays, leaveType: row.leaveType.name }));
  }
  if (call.purpose === "OVERTIME_REMINDER") {
    const rows = await db.overtimeRequest.findMany({ where: { organizationId: call.organizationId, employeeId: call.employeeId }, orderBy: { createdAt: "desc" }, take: 3, select: { status: true, plannedDate: true, plannedStartTime: true, plannedEndTime: true, requestedMinutes: true, approvedMinutes: true } });
    result.overtimeRequests = rows;
  }
  if (call.purpose === "INTERVIEW_SCHEDULING") result.requiresHrScheduling = true;
  return result;
}

module.exports = { PURPOSES, getStatus, initiateCall, listCalls, listEligibleEmployees, createExotelProvider, verifyExotelCallbackToken, verifyExotelSessionWebhookToken, verifyExotelSessionEndWebhookToken, createExotelSessionStartResponse, captureExotelSessionEnd, processExotelStatus, processExotelPassthru, captureToolOutcome, getCallContext, createToolToken, verifyToolToken, verifyToolCredential, buildEmployeeQuery, buildCallRecord, buildDialedCallUpdate, buildExotelRequest, readExotelResponse, setProviderForTests, resetProviderForTests, ALLOWED_STATUSES };

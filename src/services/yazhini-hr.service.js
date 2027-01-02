const crypto = require("node:crypto");
const prisma = require("../config/database");

const ACTIVE_CALL_STATUSES = ["INITIATING", "QUEUED", "IN_PROGRESS"];
const VERIFIED_CALL_STATUS = ["IN_PROGRESS"];
const OTP_TTL_MS = 5 * 60 * 1000;
const VERIFY_TTL_MS = 15 * 60 * 1000;
const OTP_COOLDOWN_MS = 60 * 1000;
const OTP_WINDOW_MS = 15 * 60 * 1000;
const MAX_CALL_SENDS = 3;
const MAX_EMPLOYEE_SENDS = 3;
const MAX_OTP_ATTEMPTS = 5;
const TOOL_ACTIONS = new Set([
  "attendance", "leave_balance", "leave_status", "permission",
  "overtime", "payroll", "shift_details",
]);

const fail = (message, statusCode, code) => Object.assign(new Error(message), { statusCode, code });

function otpConfig() {
  return {
    enabled: String(process.env.YAZHINI_OTP_DELIVERY_ENABLED || "").toLowerCase() === "true",
    inputMode: String(process.env.YAZHINI_OTP_INPUT_MODE || "").trim().toLowerCase(),
    hashSecret: String(process.env.YAZHINI_OTP_HASH_SECRET || ""),
    apiKey: String(process.env.EXOTEL_API_KEY || "").trim(),
    apiToken: String(process.env.EXOTEL_API_TOKEN || "").trim(),
    accountSid: String(process.env.EXOTEL_ACCOUNT_SID || "").trim(),
    region: String(process.env.EXOTEL_REGION || "in").trim().toLowerCase(),
    senderId: String(process.env.EXOTEL_SMS_SENDER_ID || "").trim(),
    dltEntityId: String(process.env.EXOTEL_DLT_ENTITY_ID || "").trim(),
    dltTemplateId: String(process.env.EXOTEL_DLT_TEMPLATE_ID || "").trim(),
  };
}

function otpDeliveryReady(config = otpConfig()) {
  return config.enabled && config.inputMode === "clocked-app" && Boolean(
    config.hashSecret && config.apiKey && config.apiToken && config.accountSid &&
    config.senderId && config.dltEntityId && config.dltTemplateId,
  );
}

function buildOtpRequest(config, phone, code) {
  if (!config.apiKey || !config.apiToken || !config.accountSid || !config.senderId || !config.dltEntityId || !config.dltTemplateId) {
    throw fail("Yazhini OTP delivery is not configured.", 503, "YAZHINI_OTP_NOT_CONFIGURED");
  }
  const host = config.region === "sg" || config.region === "com" ? "https://api.exotel.com" : "https://api.in.exotel.com";
  const body = `Clocked verification code: ${code}. Expires in 5 minutes. Do not share this code.`;
  const form = new URLSearchParams({
    From: config.senderId,
    To: phone,
    Body: body,
    SmsType: "transactional",
    DltEntityId: config.dltEntityId,
    DltTemplateId: config.dltTemplateId,
    Priority: "high",
  });
  return {
    url: `${host}/v1/Accounts/${encodeURIComponent(config.accountSid)}/Sms/send`,
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${config.apiKey}:${config.apiToken}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: form.toString(),
  };
}

function createExotelOtpSender(config = otpConfig(), fetchImpl = globalThis.fetch) {
  return async (phone, code) => {
    const request = buildOtpRequest(config, phone, code);
    const { url, ...init } = request;
    const response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw fail("OTP delivery failed.", 502, "YAZHINI_OTP_DELIVERY_FAILED");
    const payload = await response.json().catch(() => ({}));
    if (!payload?.SMSMessage?.Sid) throw fail("OTP delivery failed.", 502, "YAZHINI_OTP_DELIVERY_FAILED");
    return { accepted: true };
  };
}

function hashOtp(secret, callId, code) {
  return crypto.createHmac("sha256", secret).update(`${callId}:${code}`).digest("hex");
}

function timingSafeHexEqual(a, b) {
  if (!/^[a-f0-9]{64}$/i.test(String(a || "")) || !/^[a-f0-9]{64}$/i.test(String(b || ""))) return false;
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function callOwnerWhere(user, callId) {
  if (!user?.id || !user?.organizationId) throw fail("Authentication is required.", 401, "AUTH_REQUIRED");
  if (!callId || String(callId).length > 64) throw fail("Call reference is invalid.", 400, "INVALID_CALL_REFERENCE");
  return {
    id: String(callId),
    organizationId: user.organizationId,
    status: { in: ACTIVE_CALL_STATUSES },
    employee: { userId: user.id, deletedAt: null },
  };
}

async function getOwnedActiveCall(user, callId, db = prisma) {
  const call = await db.yazhiniCall.findFirst({
    where: { ...callOwnerWhere(user, callId), providerCallSid: { not: null }, status: { in: VERIFIED_CALL_STATUS } },
    select: {
      id: true,
      organizationId: true,
      employeeId: true,
      purpose: true,
      status: true,
      identityOtpHash: true,
      identityOtpExpiresAt: true,
      identityOtpSentAt: true,
      identityOtpSendCount: true,
      identityOtpAttempts: true,
      identityVerifiedAt: true,
      identityVerifiedUntil: true,
      employee: { select: { id: true, userId: true, phone: true, firstName: true, lastName: true } },
    },
  });
  if (!call) throw fail("Active Yazhini call not found for this account.", 404, "YAZHINI_CALL_NOT_FOUND");
  return call;
}

async function listPendingCalls(user, db = prisma) {
  if (!user?.id || !user?.organizationId) throw fail("Authentication is required.", 401, "AUTH_REQUIRED");
  const employee = await db.employee.findFirst({
    where: { userId: user.id, organizationId: user.organizationId, deletedAt: null },
    select: { id: true },
  });
  if (!employee) return [];
  const calls = await db.yazhiniCall.findMany({
    where: { employeeId: employee.id, organizationId: user.organizationId, providerCallSid: { not: null }, status: { in: VERIFIED_CALL_STATUS } },
    orderBy: { createdAt: "desc" }, take: 5,
    select: { id: true, purpose: true, status: true, createdAt: true, identityVerifiedUntil: true },
  });
  const now = Date.now();
  return calls.map((call) => ({
    callId: call.id,
    purpose: call.purpose,
    status: call.status,
    createdAt: call.createdAt,
    verified: Boolean(call.identityVerifiedUntil && new Date(call.identityVerifiedUntil).getTime() > now),
  }));
}

async function requestOtp(user, callId, deps = {}) {
  const config = deps.config || otpConfig();
  if (!otpDeliveryReady(config)) throw fail("Identity verification is not available yet. Open Clocked support or try again later.", 503, "YAZHINI_OTP_NOT_CONFIGURED");
  const db = deps.db || prisma;
  const call = await getOwnedActiveCall(user, callId, db);
  if (!call.employee.phone) throw fail("No registered mobile number is available for this employee.", 409, "YAZHINI_MOBILE_MISSING");
  const phone = String(call.employee.phone).replace(/[\s()-]/g, "");
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw fail("The registered mobile number needs an administrator update before verification.", 409, "YAZHINI_MOBILE_INVALID");
  const now = deps.now ? new Date(deps.now) : new Date();
  const windowStart = new Date(now.getTime() - OTP_WINDOW_MS);
  const recent = await db.yazhiniCall.findMany({
    where: { employeeId: call.employeeId, organizationId: user.organizationId, identityOtpSentAt: { gte: windowStart } },
    select: { id: true }, take: MAX_EMPLOYEE_SENDS,
  });
  if (recent.length >= MAX_EMPLOYEE_SENDS) throw fail("Too many verification messages. Try again later.", 429, "YAZHINI_OTP_RATE_LIMITED");

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const otpHash = hashOtp(config.hashSecret, call.id, code);
  const update = await db.yazhiniCall.updateMany({
    where: {
      id: call.id,
      organizationId: user.organizationId,
      status: { in: ACTIVE_CALL_STATUSES },
      identityOtpSendCount: { lt: MAX_CALL_SENDS },
      AND: [
        { OR: [{ identityVerifiedAt: null }, { identityVerifiedUntil: { lte: now } }] },
        { OR: [{ identityOtpSentAt: null }, { identityOtpSentAt: { lte: new Date(now.getTime() - OTP_COOLDOWN_MS) } }] },
      ],
    },
    data: {
      identityOtpHash: otpHash,
      identityOtpExpiresAt: new Date(now.getTime() + OTP_TTL_MS),
      identityOtpSentAt: now,
      identityOtpSendCount: { increment: 1 },
      identityOtpAttempts: 0,
      identityVerifiedAt: null,
      identityVerifiedUntil: null,
    },
  });
  if (update.count !== 1) throw fail("A verification code was already sent recently. Try again shortly.", 429, "YAZHINI_OTP_RATE_LIMITED");

  try {
    const send = deps.sendOtp || createExotelOtpSender(config, deps.fetchImpl);
    await send(phone, code);
  } catch {
    await db.yazhiniCall.updateMany({
      where: { id: call.id, identityOtpHash: otpHash },
      data: { identityOtpHash: null, identityOtpExpiresAt: null },
    }).catch(() => undefined);
    throw fail("We couldn't send a verification code. Try again later.", 502, "YAZHINI_OTP_DELIVERY_FAILED");
  }
  return { sent: true, destination: `ending ${phone.slice(-4)}`, expiresInSeconds: OTP_TTL_MS / 1000 };
}

async function verifyOtp(user, callId, submittedCode, deps = {}) {
  const config = deps.config || otpConfig();
  if (!config.hashSecret || config.inputMode !== "clocked-app") throw fail("Identity verification is not available yet.", 503, "YAZHINI_OTP_NOT_CONFIGURED");
  const code = String(submittedCode || "").trim();
  if (!/^\d{6}$/.test(code)) throw fail("Enter the six-digit code in Clocked.", 400, "INVALID_OTP");
  const db = deps.db || prisma;
  const call = await getOwnedActiveCall(user, callId, db);
  const now = deps.now ? new Date(deps.now) : new Date();
  if (call.identityVerifiedUntil && new Date(call.identityVerifiedUntil) > now) return { verified: true, expiresAt: call.identityVerifiedUntil };
  if (!call.identityOtpHash || !call.identityOtpExpiresAt || new Date(call.identityOtpExpiresAt) <= now) {
    throw fail("Verification code expired. Request a new code in Clocked.", 410, "YAZHINI_OTP_EXPIRED");
  }
  if (call.identityOtpAttempts >= MAX_OTP_ATTEMPTS) throw fail("Too many incorrect codes. Request a new code later.", 429, "YAZHINI_OTP_RATE_LIMITED");

  const candidate = hashOtp(config.hashSecret, call.id, code);
  if (!timingSafeHexEqual(call.identityOtpHash, candidate)) {
    const attempts = call.identityOtpAttempts + 1;
    await db.yazhiniCall.updateMany({
      where: { id: call.id, identityOtpHash: call.identityOtpHash, identityOtpAttempts: { lt: MAX_OTP_ATTEMPTS } },
      data: { identityOtpAttempts: { increment: 1 }, ...(attempts >= MAX_OTP_ATTEMPTS ? { identityOtpHash: null, identityOtpExpiresAt: null } : {}) },
    });
    throw fail("That verification code is incorrect.", 401, "INVALID_OTP");
  }

  const expiresAt = new Date(now.getTime() + VERIFY_TTL_MS);
  const consumed = await db.yazhiniCall.updateMany({
    where: {
      id: call.id,
      organizationId: user.organizationId,
      status: { in: ACTIVE_CALL_STATUSES },
      identityOtpHash: call.identityOtpHash,
      identityOtpExpiresAt: { gt: now },
      identityOtpAttempts: { lt: MAX_OTP_ATTEMPTS },
      identityVerifiedAt: null,
    },
    data: {
      identityOtpHash: null,
      identityOtpExpiresAt: null,
      identityOtpConsumedAt: now,
      identityVerifiedAt: now,
      identityVerifiedUntil: expiresAt,
    },
  });
  if (consumed.count !== 1) throw fail("Verification could not be completed. Request a new code in Clocked.", 409, "YAZHINI_OTP_ALREADY_USED");
  return { verified: true, expiresAt };
}

async function getVerifiedCall(callId, presentedSecret, db = prisma, now = new Date()) {
  if (!validToolCredential(callId, presentedSecret, now)) throw fail("Invalid Yazhini tool credentials.", 401, "INVALID_TOOL_CREDENTIALS");
  if (!callId || String(callId).length > 64) throw fail("Invalid call reference.", 400, "INVALID_CALL_REFERENCE");
  const call = await db.yazhiniCall.findFirst({
    where: { id: String(callId), providerCallSid: { not: null }, status: { in: ["IN_PROGRESS"] }, identityVerifiedUntil: { gt: now } },
    select: {
      id: true, organizationId: true, employeeId: true, purpose: true,
      employee: { select: { id: true, userId: true, firstName: true, lastName: true, employeeCode: true, shift: { select: { id: true, name: true, startTime: true, endTime: true, breakMinutes: true, workingDays: true } } } },
    },
  });
  if (!call) throw fail("Employee verification is required in Clocked before HR information can be shared.", 403, "YAZHINI_IDENTITY_REQUIRED");
  if (!call.employee.userId) throw fail("This employee does not have an active Clocked account for secure verification.", 403, "YAZHINI_IDENTITY_REQUIRED");
  return call;
}

async function getIdentityStatus(callId, presentedSecret, db = prisma, now = new Date()) {
  if (!validToolCredential(callId, presentedSecret, now)) throw fail("Invalid Yazhini tool credentials.", 401, "INVALID_TOOL_CREDENTIALS");
  if (!callId || String(callId).length > 64) throw fail("Invalid call reference.", 400, "INVALID_CALL_REFERENCE");
  const call = await db.yazhiniCall.findFirst({
    where: { id: String(callId), providerCallSid: { not: null }, status: { in: ACTIVE_CALL_STATUSES } },
    select: { identityVerifiedUntil: true },
  });
  if (!call) return { verified: false, action: "end_call" };
  const verified = Boolean(call.identityVerifiedUntil && new Date(call.identityVerifiedUntil) > now);
  return { verified, action: verified ? "continue" : "ask_employee_to_open_clocked_app" };
}

function validToolCredential(callId, credential, now = new Date()) {
  const expected = String(process.env.YAZHINI_TOOL_SHARED_SECRET || "");
  const header = typeof credential === "string" ? credential : credential?.header;
  const provided = Buffer.from(String(header || ""));
  const expectedBytes = Buffer.from(expected);
  const headerValid = Boolean(expected && expectedBytes.length === provided.length && crypto.timingSafeEqual(expectedBytes, provided));
  const token = typeof credential === "object" ? String(credential?.token || "") : "";
  const match = /^v1\.([A-Za-z0-9_-]{1,64})\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!expected || !match || match[1] !== String(callId || "")) return headerValid;
  const expiresAt = Number(match[2]) * 1000;
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(expiresAt) || expiresAt <= nowMs || expiresAt > nowMs + 60 * 60 * 1000 + 1000) return headerValid;
  const payload = `v1.${match[1]}.${match[2]}`;
  const signature = Buffer.from(crypto.createHmac("sha256", expected).update(payload).digest("base64url"));
  const presented = Buffer.from(match[3]);
  const tokenValid = signature.length === presented.length && crypto.timingSafeEqual(signature, presented);
  return headerValid || tokenValid;
}

async function getToolData(call, action, deps = {}) {
  if (!TOOL_ACTIONS.has(action)) throw fail("This Yazhini HR tool is not supported.", 400, "YAZHINI_TOOL_NOT_SUPPORTED");
  const employee = call.employee;
  const userId = employee.userId;
  const organizationId = call.organizationId;
  const supplied = deps.services || {};
  const attendance = supplied.attendance || require("./attendance.service");
  const leave = supplied.leave || require("./leave.service");
  const permission = supplied.permission || require("./permission.service");
  const overtime = supplied.overtime || require("./overtime.service");
  const payroll = supplied.payroll || require("./payroll.service");
  if (action === "attendance") {
    const result = await attendance.getMyAttendance(userId, organizationId, { page: 1, limit: 5 }, "EMPLOYEE");
    return { records: result.records.map((row) => ({ date: row.date, status: row.status, checkIn: row.checkIn, checkOut: row.checkOut, overtimeMinutes: row.overtimeMinutes })), total: result.total };
  }
  if (action === "leave_balance") {
    const balances = await leave.getLeaveBalances(userId, organizationId);
    return balances.map((row) => ({ leaveType: row.leaveType?.name || "Leave", year: row.year, allocatedDays: row.allocatedDays, usedDays: row.usedDays, pendingDays: row.pendingDays, remainingDays: row.remainingDays }));
  }
  if (action === "leave_status") {
    const rows = await leave.getMyLeaveRequests(userId, organizationId);
    return rows.slice(0, 10).map((row) => ({ status: row.status, leaveType: row.leaveType?.name || null, startDate: row.startDate, endDate: row.endDate, days: row.totalDays, reviewNote: row.reviewNote || null }));
  }
  if (action === "permission") {
    const result = await permission.listMine(organizationId, userId);
    const rows = result.requests || [];
    return rows.slice(0, 10).map((row) => ({ date: row.date, status: row.status, hours: row.hours, startTime: row.startTime, endTime: row.endTime, reviewNote: row.reviewNote || null }));
  }
  if (action === "overtime") {
    const rows = await overtime.getMyOvertimeRequests(userId, organizationId);
    return rows.slice(0, 10).map((row) => ({ status: row.status, date: row.plannedDate || row.attendance?.date || null, requestedMinutes: row.requestedMinutes, approvedMinutes: row.approvedMinutes, plannedStartTime: row.plannedStartTime, plannedEndTime: row.plannedEndTime }));
  }
  if (action === "payroll") {
    const rows = await payroll.getMyPayslips(userId, organizationId);
    return rows.slice(0, 3).map((row) => ({ month: row.month, year: row.year, status: row.status, netSalary: row.netSalary ?? row.netPay ?? null, currency: "INR" }));
  }
  const shift = employee.shift;
  return shift ? { name: shift.name, startTime: shift.startTime, endTime: shift.endTime, breakMinutes: shift.breakMinutes, workingDays: shift.workingDays } : { available: false };
}

async function createSupportTicket(call, payload, deps = {}) {
  const subject = String(payload?.subject || "").trim().slice(0, 160);
  const description = String(payload?.description || "").trim().slice(0, 2000);
  if (!subject || !description) throw fail("A short subject and description are required.", 400, "INVALID_TICKET");
  const support = deps.supportService || require("./support.service");
  const user = { id: call.employee.userId, organizationId: call.organizationId, role: "EMPLOYEE", employee: call.employee };
  const ticket = await support.create(call.organizationId, user, {
    subject,
    description,
    category: "EMPLOYEE",
    supportTeam: "HR",
    priority: payload?.priority === "URGENT" ? "URGENT" : "HIGH",
    sourcePage: "Yazhini HR voice assistant",
  });
  return { reference: ticket.reference, subject: ticket.subject, status: ticket.status };
}

async function escalateToHr(call, payload, deps = {}) {
  const subject = String(payload?.subject || "Employee requested HR escalation").trim().slice(0, 160);
  const description = String(payload?.description || "").trim().slice(0, 2000);
  if (!description) throw fail("A short description is required for HR escalation.", 400, "INVALID_ESCALATION");
  return createSupportTicket(call, { subject, description, priority: "URGENT" }, deps);
}

module.exports = {
  otpConfig, otpDeliveryReady, buildOtpRequest, createExotelOtpSender, hashOtp,
  listPendingCalls, requestOtp, verifyOtp, getIdentityStatus, getVerifiedCall, getToolData,
  createSupportTicket, escalateToHr, constants: { OTP_TTL_MS, VERIFY_TTL_MS, OTP_COOLDOWN_MS, OTP_WINDOW_MS, MAX_CALL_SENDS, MAX_EMPLOYEE_SENDS, MAX_OTP_ATTEMPTS },
};

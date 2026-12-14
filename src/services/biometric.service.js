const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const prisma = require("../config/database");
const attendanceService = require("./attendance.service");

function rawKey() {
  return `wp_bio_${crypto.randomBytes(24).toString("hex")}`;
}

function normalizeCredentialType(value) {
  const type = String(value || "CARD_UID").trim().toUpperCase();
  return ["CARD_UID", "NFC_UID", "BIOMETRIC_USER_ID"].includes(type) ? type : "CARD_UID";
}

// Card readers commonly emit the same UID as `04 a1-b2:c3`, `04A1B2C3`,
// or with a trailing line break. Store one canonical representation so a
// mapped card is still found regardless of the reader/connector format.
function normalizeCredentialValue(value, credentialType = "CARD_UID") {
  const text = String(value ?? "").trim().toUpperCase();
  if (!text) return "";
  return credentialType === "BIOMETRIC_USER_ID" ? text : text.replace(/[\s:-]/g, "");
}

function normalizedEventId(value) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, 200) : null;
}

async function createDevice(organizationId, { name, location }) {
  if (!name || !String(name).trim()) {
    const err = new Error("Device name is required");
    err.statusCode = 400;
    throw err;
  }
  const apiKey = rawKey();
  const device = await prisma.biometricDevice.create({
    data: {
      organizationId,
      name: String(name).trim(),
      location: location ? String(location).trim() : null,
      apiKeyHash: await bcrypt.hash(apiKey, 10),
      apiKeyPrefix: apiKey.slice(0, 12),
    },
  });
  return { ...device, apiKey };
}

async function listDevices(organizationId) {
  return prisma.biometricDevice.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      name: true,
      location: true,
      apiKeyPrefix: true,
      isActive: true,
      lastSeenAt: true,
      createdAt: true,
    },
  });
}

async function revokeDevice(organizationId, id) {
  await prisma.biometricDevice.updateMany({
    where: { id, organizationId },
    data: { isActive: false },
  });
  return { success: true };
}

async function listCredentials(organizationId) {
  return prisma.biometricCredential.findMany({
    where: { organizationId },
    orderBy: { createdAt: "desc" },
    include: {
      employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, status: true } },
    },
  });
}

async function assignCard(organizationId, { employeeId, cardUid, cardId, credentialValue, credentialType, label }) {
  const type = normalizeCredentialType(credentialType);
  const value = normalizeCredentialValue(cardUid || cardId || credentialValue, type);
  if (!employeeId || !value) {
    const err = new Error("Employee and card ID are required");
    err.statusCode = 400;
    throw err;
  }
  const employee = await prisma.employee.findFirst({
    where: { id: String(employeeId), organizationId, deletedAt: null },
    select: { id: true },
  });
  if (!employee) {
    const err = new Error("Employee not found");
    err.statusCode = 404;
    throw err;
  }
  const cardOwner = await prisma.biometricCredential.findFirst({
    where: { organizationId, credentialType: type, cardUid: value, NOT: { employeeId: String(employeeId) } },
    select: { employeeId: true },
  });
  if (cardOwner) {
    const err = new Error("This card is already assigned to another employee");
    err.statusCode = 409;
    throw err;
  }
  return prisma.biometricCredential.upsert({
    where: { organizationId_employeeId_credentialType: { organizationId, employeeId: String(employeeId), credentialType: type } },
    update: { cardUid: value, label: label ? String(label).trim() : null, isActive: true },
    create: { organizationId, employeeId: String(employeeId), credentialType: type, cardUid: value, label: label ? String(label).trim() : null },
    include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true, status: true } } },
  });
}

async function removeCard(organizationId, id) {
  await prisma.biometricCredential.deleteMany({ where: { id, organizationId } });
  return { success: true };
}

async function resolveDevice(apiKey) {
  if (!apiKey) return null;
  const prefix = String(apiKey).slice(0, 12);
  const candidates = await prisma.biometricDevice.findMany({
    where: { apiKeyPrefix: prefix, isActive: true },
  });
  for (const device of candidates) {
    if (await bcrypt.compare(apiKey, device.apiKeyHash)) return device;
  }
  return null;
}

async function ingestPunch({ apiKey, employeeCode, cardUid, cardId, badgeId, credentialValue, credentialType, punchType, timestamp, eventId }) {
  const device = await resolveDevice(apiKey);
  if (!device) {
    const err = new Error("Invalid biometric device key");
    err.statusCode = 401;
    throw err;
  }
  const normalizedType = normalizeCredentialType(credentialType);
  const normalizedCard = normalizeCredentialValue(cardUid || cardId || badgeId || credentialValue, normalizedType);
  const punchMethod = normalizedCard && normalizedType !== "BIOMETRIC_USER_ID" ? "CARD_SCAN" : "BIOMETRIC";
  const employee = normalizedCard
    ? (await prisma.biometricCredential.findFirst({
        where: { organizationId: device.organizationId, credentialType: normalizedType, cardUid: normalizedCard, isActive: true, employee: { deletedAt: null, status: { in: ["ACTIVE", "PROBATION", "NOTICE_PERIOD"] } } },
        include: { employee: true },
      }))?.employee
    : await prisma.employee.findFirst({
        where: {
          organizationId: device.organizationId,
          employeeCode: String(employeeCode || "").trim(),
          deletedAt: null,
          status: { in: ["ACTIVE", "PROBATION", "NOTICE_PERIOD"] },
        },
      });
  if (!employee) {
    const err = new Error(normalizedCard ? "Credential is not assigned to an active employee" : "Employee code not found");
    err.statusCode = 404;
    throw err;
  }

  const normalizedEvent = normalizedEventId(eventId);
  const durableEventId = normalizedEvent
    ? `${device.organizationId}:${employee.userId || "anon"}:${normalizedEvent}`
    : null;
  if (durableEventId && prisma.attendanceEvent?.findFirst) {
    const previous = await prisma.attendanceEvent.findFirst({
      where: { clientEventId: durableEventId },
      include: { attendance: true },
    });
    if (previous) {
      return {
        punch: previous.type === "CHECK_OUT" ? "OUT" : "IN",
        method: previous.method || punchMethod,
        attendance: previous.attendance,
        deviceId: device.id,
        duplicate: true,
      };
    }
  }

  let type = String(punchType || "TOGGLE").toUpperCase();
  if (type === "TOGGLE") {
    // Some employee records intentionally have no login user. Resolving the
    // status by userId made every toggle from those cards become an IN.
    const openAttendance = attendanceService.findOpenAttendance
      ? await attendanceService.findOpenAttendance(employee.id, device.organizationId, new Date())
      : await attendanceService.getTodayStatus(employee.userId, device.organizationId, "EMPLOYEE");
    type = openAttendance?.clockedIn !== undefined
      ? (openAttendance.clockedIn ? "OUT" : "IN")
      : (openAttendance?.checkIn && !openAttendance?.checkOut ? "OUT" : "IN");
  }
  if (type !== "IN" && type !== "OUT") {
    const err = new Error("punchType must be IN, OUT, or TOGGLE");
    err.statusCode = 400;
    throw err;
  }

  await prisma.biometricDevice.update({
    where: { id: device.id },
    data: { lastSeenAt: new Date() },
  });

  const punchArgs = {
    userId: employee.userId,
    employeeId: employee.id,
    organizationId: device.organizationId,
    timestamp,
    actorRole: "COMPANY_ADMIN",
    skipGeofence: true,
    source: "BIOMETRIC",
    punchMethod,
    workMode: "OFFICE",
    clientEventId: normalizedEvent,
  };

  if (type === "OUT") {
    const updated = await attendanceService.checkOut(punchArgs);
    return { punch: "OUT", method: punchMethod, attendance: updated.attendance || updated, deviceId: device.id };
  }

  const created = await attendanceService.checkIn(punchArgs);
  return { punch: "IN", method: punchMethod, attendance: created.attendance || created, deviceId: device.id };
}

module.exports = { createDevice, listDevices, revokeDevice, listCredentials, assignCard, removeCard, ingestPunch };

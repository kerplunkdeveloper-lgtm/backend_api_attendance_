const prisma = require("../config/database");
const { assertCanReview, visibleToReviewer, ADMIN_ROLES } = require("../utils/approvalChain");
const { parsePagination } = require("../utils/pagination");
const { getDayOff, getOrgDateOnly } = require("./attendance.service");
const fcmService = require("./firebase-messaging.service");

const REASONS = {
  SHOOT: "Shoot",
  TRAVEL: "Travel",
  CLIENT_VISIT: "Client visit",
  OTHER: "Other company work",
};
const KIND_LABEL = { WEEK_OFF: "weekly off", HOLIDAY: "holiday", COMPANY_LEAVE: "company leave" };
const MAX_NOTE = 300;

const fail = (message, statusCode = 400, code) => {
  const error = new Error(message);
  error.statusCode = statusCode;
  if (code) error.code = code;
  return error;
};

const dateLabel = (date) =>
  new Date(date).toLocaleDateString("en-IN", { weekday: "long", day: "numeric", month: "short", timeZone: "UTC" });
const dateKey = (date) => new Date(date).toISOString().slice(0, 10);

const notifyMany = async (organizationId, userIds, title, message, type = "ATTENDANCE") => {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  try {
    await prisma.notification.createMany({
      data: ids.map((userId) => ({ organizationId, userId, title, message, type })),
    });
  void fcmService.sendToUsers(ids.map((userId) => ({ userId, title, message, type })));
  } catch (err) {
    // A failed notification must never undo the request itself.
    console.warn("[DayOffWork] notification failed:", err.message);
  }
};

class DayOffWorkService {
  /**
   * An employee asks to work on a weekly off, holiday or company leave.
   * Older clients can omit the date to request for today. A rejected request can be reopened.
   */
  async createRequest(userId, organizationId, { reasonType, note, date: requestedDate } = {}) {
    const reason = String(reasonType || "").toUpperCase();
    if (!REASONS[reason]) throw fail(`Choose why you are working: ${Object.values(REASONS).join(", ")}.`);
    const cleanNote = String(note || "").trim().slice(0, MAX_NOTE);
    if (reason === "OTHER" && cleanNote.length < 3) throw fail("Tell us what the work is.");

    let requestedDateKey = null;
    let date = null;
    if (requestedDate !== undefined && requestedDate !== null && String(requestedDate).trim()) {
      requestedDateKey = String(requestedDate).trim();
      const match = requestedDateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!match) throw fail("Choose a valid full-day OT date.");
      const [year, month, day] = match.slice(1).map(Number);
      date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
        throw fail("Choose a valid full-day OT date.");
      }
    }

    const employee = await prisma.employee.findFirst({
      where: { userId, organizationId, deletedAt: null },
      include: { branch: true, shift: true, user: { select: { role: true } } },
    });
    if (!employee) throw fail("Active employee profile not found", 404);

    const today = await getOrgDateOnly(organizationId, new Date());
    const todayKey = dateKey(today);
    if (requestedDateKey && requestedDateKey < todayKey) throw fail("Full-day OT requests must be for today or a future date.");
    const dayOff = await getDayOff(organizationId, employee, requestedDateKey || new Date());
    if (!dayOff) {
      throw fail(requestedDateKey
        ? "Full-day OT requests are only for a weekly off, holiday or company leave. Use Request Overtime for extra hours after a regular shift."
        : "Today is a normal working day. You can punch in directly.");
    }
    date = date || (dayOff.date instanceof Date ? dayOff.date : new Date(`${dayOff.date || todayKey}T00:00:00.000Z`));

    const existing = await prisma.dayOffWorkRequest.findFirst({ where: { employeeId: employee.id, date } });
    if (existing?.status === "PENDING") throw fail("Your request is already waiting for approval.", 409);
    if (existing?.status === "APPROVED") throw fail("Your request is already approved. You can punch in.", 409);

    const data = { dayKind: dayOff.kind, reasonType: reason, note: cleanNote || null, status: "PENDING", reviewedBy: null, reviewNote: null, reviewedAt: null };
    // Reopening must not undo a decision made meanwhile, and two taps must not create two requests.
    let request;
    if (existing) {
      const claim = await prisma.dayOffWorkRequest.updateMany({
        where: { id: existing.id, organizationId, status: existing.status },
        data,
      });
      if (!claim.count) throw fail("This request just changed. Refresh and try again.", 409);
      request = await prisma.dayOffWorkRequest.findFirst({ where: { id: existing.id, organizationId } });
    } else {
      try {
        request = await prisma.dayOffWorkRequest.create({ data: { organizationId, employeeId: employee.id, date, ...data } });
      } catch (error) {
        if (error?.code === "P2002") throw fail("Your request is already waiting for approval.", 409);
        throw error;
      }
    }

    // Employee requests go to HR and admins; HR/admin requests remain admin-only.
    const reviewerRoles = employee.user?.role === "EMPLOYEE" ? ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"] : ["SUPER_ADMIN", "COMPANY_ADMIN"];
    const reviewers = await prisma.user.findMany({
      where: { organizationId, isActive: true, role: { in: reviewerRoles }, id: { not: userId } },
      select: { id: true },
    });
    const name = `${employee.firstName} ${employee.lastName || ""}`.trim();
    await notifyMany(
      organizationId,
      reviewers.map((u) => u.id),
      reason === "SHOOT" ? "Shoot approval required" : "Day-off work approval required",
      `${name} wants to work on ${dateLabel(date)} (${KIND_LABEL[dayOff.kind]}): ${REASONS[reason]}${cleanNote ? ` - ${cleanNote}` : ""}. Open Approvals to review it.`,
      "APPROVAL",
    );

    return request;
  }

  async getMyRequests(userId, organizationId) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId } });
    if (!employee) return [];
    return prisma.dayOffWorkRequest.findMany({
      where: { employeeId: employee.id, organizationId },
      orderBy: { date: "desc" },
      take: 30,
    });
  }

  /** Requests for review, with a count per status for the filter chips. */
  async getRequests(organizationId, query = {}, reviewerRole = "COMPANY_ADMIN") {
    const { status, page = 1, limit = 50 } = query;
    const visible = { organizationId, ...visibleToReviewer(reviewerRole) };
    const where = { ...visible };
    if (status && status !== "ALL") where.status = status;
    const { limit: take, skip, page: curPage } = parsePagination({ page, limit }, { defaultLimit: 50 });

    const [records, total, grouped] = await Promise.all([
      prisma.dayOffWorkRequest.findMany({
        where,
        include: {
          employee: {
            select: { id: true, firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } },
          },
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        take,
        skip,
      }),
      prisma.dayOffWorkRequest.count({ where }),
      prisma.dayOffWorkRequest.groupBy({ by: ["status"], where: visible, _count: { _all: true } }),
    ]);

    // A day-off approval only authorizes punching on the requested local
    // calendar date. Once that date has ended, the reviewer must use an
    // attendance correction workflow instead of approving a stale request.
    const today = await getOrgDateOnly(organizationId, new Date());
    const todayKey = dateKey(today);
    const approvalWindowClosed = (date) => dateKey(date) < todayKey;
    const enrichedRecords = records.map((record) => ({
      ...record,
      approvalWindowClosed: record.status === "PENDING" && approvalWindowClosed(record.date),
    }));

    const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
    for (const row of grouped) counts[row.status] = row._count._all;
    return { records: enrichedRecords, total, page: curPage, totalPages: Math.ceil(total / take) || 1, counts };
  }

  async reviewRequest(requestId, organizationId, reviewerUserId, { status, reviewNote } = {}, reviewerRole = "COMPANY_ADMIN") {
    if (!["APPROVED", "REJECTED"].includes(status)) throw fail("Status must be APPROVED or REJECTED");

    const request = await prisma.dayOffWorkRequest.findFirst({
      where: { id: requestId, organizationId },
      include: { employee: { select: { id: true, userId: true, firstName: true, user: { select: { role: true } } } } },
    });
    if (!request) throw fail("Request not found", 404);
    if (request.status !== "PENDING") throw fail(`This request was already ${request.status.toLowerCase()}.`, 409);
    if (request.employee?.userId && request.employee.userId === reviewerUserId) {
      throw fail("You cannot approve your own request.", 403);
    }
    assertCanReview(request.employee?.user?.role, reviewerRole);

    if (status === "APPROVED") {
      const today = await getOrgDateOnly(organizationId, new Date());
      if (dateKey(request.date) < dateKey(today)) {
        throw fail(
          `This request is for ${dateLabel(request.date)}, and that workday has ended. It cannot be approved now. Ask the employee to submit an attendance correction if they worked.`,
          409,
          "DAY_OFF_APPROVAL_WINDOW_CLOSED",
        );
      }
    }

    // Two reviewers can both have read it as pending: only the one whose write still finds it
    // pending decides it, so the employee never gets two contradictory answers.
    const decision = { status, reviewedBy: reviewerUserId, reviewNote: String(reviewNote || "").trim().slice(0, MAX_NOTE) || null, reviewedAt: new Date() };
    const claim = await prisma.dayOffWorkRequest.updateMany({
      where: { id: requestId, organizationId, status: "PENDING" },
      data: decision,
    });
    if (!claim.count) throw fail("This request has just been reviewed by someone else.", 409);
    const updated = await prisma.dayOffWorkRequest.findFirst({ where: { id: requestId, organizationId } });

    await notifyMany(
      organizationId,
      [request.employee?.userId],
      status === "APPROVED" ? "Day-off work approved" : "Day-off work not approved",
      status === "APPROVED"
        ? `You can punch in on ${dateLabel(request.date)}. All hours worked will be logged as overtime.`
        : `Your request to work on ${dateLabel(request.date)} was not approved.${updated.reviewNote ? ` ${updated.reviewNote}` : ""}`,
    );
    return updated;
  }
}

module.exports = new DayOffWorkService();
module.exports.REASONS = REASONS;
module.exports.ADMIN_ROLES = ADMIN_ROLES;

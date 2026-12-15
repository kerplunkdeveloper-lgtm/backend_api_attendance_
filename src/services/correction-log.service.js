const prisma = require("../config/database");
const { parsePagination } = require("../utils/pagination");
const { DEFAULT_TIMEZONE } = require("../utils/datetime");
const { employeeAvatarUrl } = require("../utils/privateMediaUrls");

const DELETER_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];
const DELETED_EVENT = "CORRECTION_LOG_DELETED";
const CORRECTION_EVENTS = ["ADMIN_CORRECTION", "CORRECTION_APPROVED", "CORRECTION_REJECTED", DELETED_EVENT];
// Manual marks written before events were typed are recognised by their text.
const correctionWhere = (organizationId, events = CORRECTION_EVENTS) => ({
  organizationId,
  entity: "ATTENDANCE",
  OR: [{ eventType: { in: events } }, { details: { startsWith: "Admin manually marked" } }],
});
const fail = (message, statusCode) => Object.assign(new Error(message), { statusCode });

/** "Status ABSENT → PRESENT · In — → 09:30 am · Out — → 06:30 pm" */
const describeChange = (before, after, timeZone) => {
  const time = (value) => (value
    ? new Intl.DateTimeFormat("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: timeZone || DEFAULT_TIMEZONE }).format(new Date(value))
    : "—");
  return [
    `Status ${before?.status || "—"} → ${after?.status || "—"}`,
    `In ${time(before?.checkIn)} → ${time(after?.checkIn)}`,
    `Out ${time(before?.checkOut)} → ${time(after?.checkOut)}`,
    `Break ${Number(before?.breakMinutes || 0)} → ${Number(after?.breakMinutes || 0)} min`,
    `Lunch ${Number(before?.lunchMinutes || 0)} → ${Number(after?.lunchMinutes || 0)} min`,
  ].join(" · ");
};

const fullName = (row) => `${row?.firstName || ""} ${row?.lastName || ""}`.trim();

class CorrectionLogService {
  async list(organizationId, query = {}) {
    const { limit, skip, page } = parsePagination(query, { defaultLimit: 10 });
    // Deletion records stay in the database and the main audit log, not in this list.
    // (A NOT filter would also drop older rows whose eventType is null.)
    const where = correctionWhere(organizationId, CORRECTION_EVENTS.filter((event) => event !== DELETED_EVENT));
    const [logs, total] = await Promise.all([
      prisma.auditLog.findMany({ where, orderBy: { createdAt: "desc" }, take: limit, skip }),
      prisma.auditLog.count({ where }),
    ]);

    // Older rows carry no employeeId; reach the employee through the attendance row.
    const unlinked = logs.filter((log) => !log.employeeId && log.entityId).map((log) => log.entityId);
    const attendanceRows = unlinked.length
      ? await prisma.attendance.findMany({ where: { organizationId, id: { in: unlinked } }, select: { id: true, employeeId: true } })
      : [];
    const employeeOfAttendance = new Map(attendanceRows.map((row) => [row.id, row.employeeId]));
    const employeeIdOf = (log) => log.employeeId || employeeOfAttendance.get(log.entityId) || null;

    const userIds = [...new Set(logs.map((log) => log.userId).filter(Boolean))];
    const employeeIds = [...new Set(logs.map(employeeIdOf).filter(Boolean))];
    const employees = await prisma.employee.findMany({
      where: { organizationId, OR: [{ id: { in: employeeIds } }, { userId: { in: userIds } }] },
      select: { id: true, userId: true, firstName: true, lastName: true, employeeCode: true, avatarUrl: true, avatarStorageKey: true },
    });
    // The subject's login account can hold their photo too, so load both sets of users.
    const users = await prisma.user.findMany({
      where: { organizationId, id: { in: [...new Set([...userIds, ...employees.map((item) => item.userId).filter(Boolean)])] } },
      select: { id: true, email: true, role: true, avatarUrl: true, avatarStorageKey: true },
    });

    return {
      success: true,
      page,
      total,
      totalPages: Math.ceil(total / limit) || 1,
      records: logs.map((log) => {
        const user = users.find((item) => item.id === log.userId);
        const actor = employees.find((item) => item.userId && item.userId === log.userId);
        const subjectId = employeeIdOf(log);
        const subject = employees.find((item) => item.id === subjectId);
        return {
          id: log.id,
          createdAt: log.createdAt,
          eventType: log.eventType || "ADMIN_CORRECTION",
          changedBy: fullName(actor) || user?.email || "Unknown user",
          changedByRole: user?.role || null,
          changedByAvatarUrl: employeeAvatarUrl(actor ? { ...actor, user } : { avatarUrl: user?.avatarUrl }),
          employeeAvatarUrl: employeeAvatarUrl(subject && { ...subject, user: users.find((item) => item.id === subject.userId) }),
          employeeName: fullName(subject) || null,
          employeeCode: subject?.employeeCode || null,
          // The internal employee id in old entries means nothing to a reader.
          details: String(log.details || "").replace(/ for employee [0-9a-f-]{36}/i, ""),
          deletable: log.eventType !== DELETED_EVENT,
        };
      }),
    };
  }

  /**
   * Removes one entry. A permanent record of who removed it, and what it said,
   * is written in the same transaction so the trail cannot be silently erased.
   */
  async remove(organizationId, id, actor) {
    if (!DELETER_ROLES.includes(actor.role)) throw fail("Only a company admin can delete correction log entries.", 403);
    const log = await prisma.auditLog.findFirst({ where: { ...correctionWhere(organizationId), id } });
    if (!log) throw fail("Log entry not found.", 404);
    if (log.eventType === DELETED_EVENT) throw fail("Deletion records cannot be deleted.", 403);
    await prisma.$transaction(async (tx) => {
      await tx.auditLog.create({
        data: {
          organizationId,
          userId: actor.id,
          action: "DELETE",
          entity: "ATTENDANCE",
          entityId: log.entityId,
          employeeId: log.employeeId,
          eventType: DELETED_EVENT,
          ipAddress: actor.ip || null,
          details: `Deleted a log entry from ${new Date(log.createdAt).toISOString().slice(0, 10)}: ${log.details || "no details"}`,
        },
      });
      await tx.auditLog.deleteMany({ where: { id: log.id, organizationId } });
    });
    return { success: true };
  }
}

module.exports = Object.assign(new CorrectionLogService(), { describeChange });

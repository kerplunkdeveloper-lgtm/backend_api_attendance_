const { assertCanReview, visibleToReviewer } = require("../utils/approvalChain");
const prisma = require("../config/database");
const { parsePagination } = require("../utils/pagination");
const { evaluateAttendanceAgainstShift, calculateLateMinutes } = require("../utils/shiftCalculator");
const { getOrgDateOnly, getOrgTimezone, resolveShift, getPolicy, getLateGraceMinutes } = require("./attendance.service");
const { DEFAULT_TIMEZONE, isOvernightShift } = require("../utils/datetime");
const notificationService = require("./notification.service");
const auditService = require("./audit.service");
const { describeChange } = require("./correction-log.service");

const parseRequestedTimestamp = (value, fieldName) => {
  if (value === undefined || value === null || value === "") return null;
  const timestamp = new Date(value);
  if (Number.isNaN(timestamp.getTime())) {
    const error = new Error(
      `${fieldName} must be a complete ISO date-time, for example 2026-09-29T09:30:00.000Z`,
    );
    error.statusCode = 400;
    throw error;
  }
  return timestamp;
};

// Requested punch times are entered as the company's wall-clock time in the
// employee form. Notifications must use the same organization timezone as the
// approvals page, never the backend machine's timezone (often UTC).
const formatOrganizationTime = (value, timeZone) => {
  const date = new Date(value);
  const options = { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: timeZone || DEFAULT_TIMEZONE };
  try {
    return new Intl.DateTimeFormat("en-IN", options).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-IN", { ...options, timeZone: DEFAULT_TIMEZONE }).format(date);
  }
};

const assertPayrollMonthUnlocked = async (organizationId, date) => {
  const target = new Date(date);
  const month = target.getUTCMonth() + 1;
  const year = target.getUTCFullYear();
  const locked = await prisma.payslip.findFirst({
    where: {
      organizationId,
      month,
      year,
      status: { in: ["APPROVED", "DISBURSED"] },
    },
    select: { id: true },
  });
  if (locked) {
    const error = new Error("Attendance cannot be corrected for a month with a locked payslip.");
    error.statusCode = 409;
    throw error;
  }
};

// Statuses that follow from the recorded times. Anything else (half day, WFH,
// leave, holiday) is a decision someone made and survives a duration change.
const TIME_DERIVED_STATUSES = ["PRESENT", "LATE", "SHORT_HOURS"];

const minutesBetween = (from, to) => Math.floor((new Date(to).getTime() - new Date(from).getTime()) / 60000);

const badRequest = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const assertPausesFit = (checkIn, checkOut, breakMinutes, lunchMinutes, pausedMinutes = 0) => {
  if (breakMinutes + lunchMinutes + pausedMinutes > minutesBetween(checkIn, checkOut)) {
    throw badRequest("Break and lunch together cannot be longer than the time between punch-in and punch-out");
  }
};

class CorrectionService {
  /**
   * Submit an attendance regularization/correction request
   */
  async createCorrectionRequest(userId, organizationId, data) {
    const { date, requestedCheckIn, requestedCheckOut, requestedBreakMinutes, requestedLunchMinutes, reason, attendanceId } = data;

    if (!date || !String(reason || "").trim()) {
      const error = new Error("Date and reason are required for attendance correction");
      error.statusCode = 400;
      throw error;
    }

    const submittedDate = new Date(date);
    if (Number.isNaN(submittedDate.getTime())) {
      const error = new Error("Date must be a valid ISO date");
      error.statusCode = 400;
      throw error;
    }

    const checkIn = parseRequestedTimestamp(requestedCheckIn, "requestedCheckIn");
    let checkOut = parseRequestedTimestamp(requestedCheckOut, "requestedCheckOut");
    const parsePauseMinutes = (value, name) => {
      if (value === undefined || value === null || value === "") return null;
      const minutes = Number(value);
      if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
        const error = new Error(`${name} must be a whole number from 0 to 1440`);
        error.statusCode = 400;
        throw error;
      }
      return minutes;
    };
    const breakMinutes = parsePauseMinutes(requestedBreakMinutes, "Break minutes");
    const lunchMinutes = parsePauseMinutes(requestedLunchMinutes, "Lunch minutes");

    const employee = await prisma.employee.findFirst({
      where: { userId, organizationId },
    });

    if (!employee) {
      const error = new Error("Active employee profile not found");
      error.statusCode = 404;
      throw error;
    }

    // The client sends the attendance row's date (UTC midnight of the local calendar day). Converting that
    // instant into the tenant's timezone would move it to the previous day for any zone behind UTC.
    const dayPrefix = typeof date === "string" ? date.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] : null;
    const targetDate = dayPrefix ? new Date(`${dayPrefix}T00:00:00.000Z`) : await getOrgDateOnly(organizationId, submittedDate);

    // Corrections opened from the employee dashboard must target the employee's
    // own completed attendance record. This prevents an unfinished Shoot Out or
    // a mismatched day from entering the HR/admin approval queue.
    let targetAttendance = null;
    if (attendanceId && typeof prisma.attendance?.findFirst === "function") {
      targetAttendance = await prisma.attendance.findFirst({
        where: { id: attendanceId, employeeId: employee.id, organizationId, date: targetDate },
        select: { id: true, checkIn: true, checkOut: true, breakMinutes: true, lunchMinutes: true },
      });
      if (!targetAttendance) {
        const error = new Error("The selected attendance record was not found for this employee and date");
        error.statusCode = 404;
        throw error;
      }
      // A missed Punch Out on a past day is exactly what regularization is for.
      // Only block an in-progress session today, which the employee can still
      // finish by punching out normally.
      const todayForSession = await getOrgDateOnly(organizationId, new Date());
      if (targetAttendance.checkIn && !targetAttendance.checkOut && targetDate.getTime() === todayForSession.getTime()) {
        const error = new Error("You are still punched in. Punch out first, or request a correction tomorrow if you forgot.");
        error.statusCode = 400;
        throw error;
      }
    }

    // A time-only correction form cannot carry the next calendar date. For a
    // flexible or overnight shift, an out time earlier than the in time is
    // therefore normalized to the following day.
    const effectiveCheckIn = checkIn || targetAttendance?.checkIn || null;
    let effectiveCheckOut = checkOut || targetAttendance?.checkOut || null;
    if (checkOut && effectiveCheckIn && checkOut.getTime() <= new Date(effectiveCheckIn).getTime()) {
      let shift = employee.shift || null;
      if (!shift && prisma.shiftOverride?.findUnique && prisma.shift?.findFirst) {
        shift = await resolveShift(employee, organizationId, targetDate);
      }
      if (employee.flexiblePunching || shift?.flexiblePunching || isOvernightShift(shift)) {
        checkOut = new Date(checkOut.getTime() + 24 * 60 * 60 * 1000);
        effectiveCheckOut = checkOut;
      }
    }

    const pauseRequested = breakMinutes !== null || lunchMinutes !== null;
    if (pauseRequested) {
      if (!targetAttendance) throw badRequest("Break time corrections must be linked to an existing attendance record");
      if (!effectiveCheckIn || !effectiveCheckOut) {
        throw badRequest("Break time can only be corrected after both punch-in and punch-out are recorded or included in this request");
      }
    }

    const today = await getOrgDateOnly(organizationId, new Date());
    if (targetDate.getTime() > today.getTime()) {
      const error = new Error("Attendance can only be corrected for today or an earlier date");
      error.statusCode = 400;
      throw error;
    }
    if (!checkIn && !checkOut && breakMinutes === null && lunchMinutes === null) {
      const error = new Error("Enter a corrected punch time or break/lunch duration");
      error.statusCode = 400;
      throw error;
    }
    if ((checkIn || checkOut) && effectiveCheckIn && effectiveCheckOut && new Date(effectiveCheckOut).getTime() <= new Date(effectiveCheckIn).getTime()) {
      throw badRequest("Punch-out time must be after punch-in time");
    }
    if (pauseRequested) {
      assertPausesFit(
        effectiveCheckIn,
        effectiveCheckOut,
        breakMinutes ?? Number(targetAttendance.breakMinutes || 0),
        lunchMinutes ?? Number(targetAttendance.lunchMinutes || 0),
      );
    }
    await assertPayrollMonthUnlocked(organizationId, targetDate);

    // Check if a pending request already exists for this date
    const existingPending = await prisma.attendanceCorrection.findFirst({
      where: {
        employeeId: employee.id,
        date: targetDate,
        status: "PENDING",
      },
    });

    if (existingPending) {
      const error = new Error("A pending correction request already exists for this date");
      error.statusCode = 400;
      throw error;
    }

    const correction = await prisma.attendanceCorrection.create({
      data: {
        organizationId,
        employeeId: employee.id,
        attendanceId: attendanceId || null,
        date: targetDate,
        requestedCheckIn: checkIn,
        requestedCheckOut: checkOut,
        requestedBreakMinutes: breakMinutes,
        requestedLunchMinutes: lunchMinutes,
        reason: String(reason).trim(),
        status: "PENDING",
      },
      include: {
        employee: {
          select: { id: true, firstName: true, lastName: true, employeeCode: true },
        },
      },
    });

    // Admins and HR are told straight away with clear punch times & reason.
    // Use the organization's timezone so this matches the approval page.
    const organizationTimezone = await getOrgTimezone(organizationId);
    const inTimeStr = checkIn ? formatOrganizationTime(checkIn, organizationTimezone) : null;
    const outTimeStr = checkOut ? formatOrganizationTime(checkOut, organizationTimezone) : null;
    const timesPart = inTimeStr && outTimeStr
      ? `(Check-in: ${inTimeStr}, Check-out: ${outTimeStr})`
      : inTimeStr
      ? `(Check-in: ${inTimeStr})`
      : outTimeStr
      ? `(Check-out: ${outTimeStr})`
      : "";
    const pausesPart = [
      breakMinutes !== null ? `Break: ${breakMinutes} min` : null,
      lunchMinutes !== null ? `Lunch: ${lunchMinutes} min` : null,
    ].filter(Boolean).join(", ");

    void notificationService.notifyReviewersOfRequest({
      organizationId,
      employeeId: employee.id,
      title: "Attendance Correction Request",
      summary: `requested attendance correction for ${targetDate.toISOString().slice(0, 10)} ${[timesPart, pausesPart && `(${pausesPart})`].filter(Boolean).join(" ")}. Reason: ${String(reason).trim().slice(0, 120)}`,
      type: "APPROVAL",
    });

    return correction;
  }

  /**
   * Get correction requests for the current employee
   */
  async getMyRequests(userId, organizationId) {
    const employee = await prisma.employee.findFirst({
      where: { userId, organizationId },
    });

    if (!employee) return [];

    return await prisma.attendanceCorrection.findMany({
      take: 500, // safety cap: a person's own history can grow for years
      where: { employeeId: employee.id, organizationId },
      include: {
        attendance: true,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Get all organization correction requests (Managers & Admins)
   */
  async getAllRequests(organizationId, query = {}, reviewerRole = "COMPANY_ADMIN") {
    const { status, employeeId, page = 1, limit = 50 } = query;
    const visible = { organizationId, ...visibleToReviewer(reviewerRole) };
    const where = { ...visible };

    if (status && status !== "ALL") {
      where.status = status;
    }
    if (employeeId) {
      where.employeeId = employeeId;
    }

    const { limit: take, skip, page: curPage } = parsePagination({ page, limit }, { defaultLimit: 50 });

    const [records, total, grouped] = await Promise.all([
      prisma.attendanceCorrection.findMany({
        where,
        include: {
          employee: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              employeeCode: true,
              department: { select: { name: true } },
              user: { select: { email: true } },
            },
          },
          attendance: true,
        },
        orderBy: { createdAt: "desc" },
        take,
        skip,
      }),
      prisma.attendanceCorrection.count({ where }),
      // Counts ignore the status filter, so the Pending / Approved / Rejected chips always show real totals.
      prisma.attendanceCorrection.groupBy({ by: ["status"], where: visible, _count: { _all: true } }),
    ]);

    const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0 };
    for (const row of grouped) counts[row.status] = row._count._all;

    return { records, total, page: curPage, totalPages: Math.ceil(total / take), counts };
  }

  /**
   * Manager / Admin Review (Approve or Reject)
   */
  async reviewRequest(requestId, organizationId, reviewerUserId, { status, reviewNote }, reviewerRole = "COMPANY_ADMIN") {
    if (!["APPROVED", "REJECTED"].includes(status)) {
      const error = new Error("Invalid status. Must be APPROVED or REJECTED");
      error.statusCode = 400;
      throw error;
    }

    const correction = await prisma.attendanceCorrection.findFirst({
      where: { id: requestId, organizationId },
      include: {
        employee: {
          include: { branch: true, shift: true, user: { select: { role: true } } },
        },
      },
    });

    if (!correction) {
      const error = new Error("Correction request not found");
      error.statusCode = 404;
      throw error;
    }

    if (correction.status !== "PENDING") {
      const error = new Error(`Request has already been ${correction.status.toLowerCase()}`);
      error.statusCode = 400;
      throw error;
    }

    if (correction.employee?.userId && correction.employee.userId === reviewerUserId) {
      const error = new Error("You cannot review your own attendance correction");
      error.statusCode = 403;
      throw error;
    }

    assertCanReview(correction.employee?.user?.role, reviewerRole);

    if (status === "APPROVED") {
      await assertPayrollMonthUnlocked(organizationId, correction.date);
    }

    // Read before the approval overwrites it, so the log can show old → new.
    const previous = status === "APPROVED" && prisma.attendance?.findFirst
      ? await prisma.attendance.findFirst({ where: { organizationId, employeeId: correction.employeeId, date: correction.date }, select: { status: true, checkIn: true, checkOut: true, breakMinutes: true, lunchMinutes: true, workingMinutes: true, lateMinutes: true, earlyMinutes: true, overtimeMinutes: true } })
      : null;
    const approvalPolicy = status === "APPROVED" ? await getPolicy(organizationId) : null;

    const reviewed = await prisma.$transaction(async (tx) => {
      // If approved, update target Attendance record
      if (status === "APPROVED") {
        const employee = correction.employee;
        const shift = await resolveShift(employee, organizationId, correction.date);

        const pauseRequested = correction.requestedBreakMinutes != null || correction.requestedLunchMinutes != null;
        const punchRequested = Boolean(correction.requestedCheckIn || correction.requestedCheckOut);
        // A break-only request relies on the recorded punches still being there.
        if (pauseRequested && !punchRequested && !(previous?.checkIn && previous?.checkOut)) {
          throw badRequest("The attendance record no longer has both punches, so this break correction cannot be applied. Reject it and ask for a new request.", 409);
        }

        const checkIn = correction.requestedCheckIn || previous?.checkIn || null;
        let checkOut = correction.requestedCheckOut || previous?.checkOut || null;
        const breakMinutes = correction.requestedBreakMinutes ?? previous?.breakMinutes ?? 0;
        const lunchMinutes = correction.requestedLunchMinutes ?? previous?.lunchMinutes ?? 0;
        const flexiblePunching = Boolean(employee?.flexiblePunching || shift?.flexiblePunching);
        const pausedMinutes = Number(previous?.pausedMinutes || 0);

        if (punchRequested && checkIn && checkOut && new Date(checkOut).getTime() <= new Date(checkIn).getTime()) {
          if (!flexiblePunching && !isOvernightShift(shift)) throw badRequest("Punch-out time must be after punch-in time");
          checkOut = new Date(new Date(checkOut).getTime() + 24 * 60 * 60 * 1000);
        }
        if (pauseRequested && checkIn && checkOut) assertPausesFit(checkIn, checkOut, breakMinutes, lunchMinutes, pausedMinutes);

        // Same timezone, late-grace rule and half-day threshold as a normal punch-out.
        const timeZone = await getOrgTimezone(organizationId);
        const metrics = shift && checkIn && checkOut
          ? evaluateAttendanceAgainstShift(
              { ...shift, flexiblePunching, graceMinutes: await getLateGraceMinutes(organizationId, shift.graceMinutes) },
              checkIn,
              checkOut,
              breakMinutes,
              { timeZone, lunchMinutes, pausedMinutes, halfDayThresholdMinutes: approvalPolicy.halfDayThresholdMinutes },
            )
          : null;

        let workingMinutes = 0;
        let lateMinutes = 0;
        let earlyMinutes = 0;
        let overtimeMinutes = 0;
        let attendanceStatus = "PRESENT";

        if (pauseRequested && !punchRequested) {
          // The punches did not move, so late/early (including any waiver) and
          // explicit statuses stay as recorded; only the durations change.
          workingMinutes = Math.max(0, minutesBetween(checkIn, checkOut) - breakMinutes - lunchMinutes - pausedMinutes);
          lateMinutes = Number(previous.lateMinutes || 0);
          earlyMinutes = Number(previous.earlyMinutes || 0);
          // On a rest day or holiday every worked minute was booked as overtime.
          const allOvertime = Number(previous.workingMinutes) > 0 && previous.overtimeMinutes === previous.workingMinutes;
          overtimeMinutes = allOvertime
            ? workingMinutes
            : metrics ? metrics.overtimeMinutes : Math.max(0, workingMinutes - 480);
          attendanceStatus = previous.status;
          if (metrics && !allOvertime && TIME_DERIVED_STATUSES.includes(previous.status)) {
            attendanceStatus = metrics.status === "SHORT_HOURS" ? "SHORT_HOURS" : lateMinutes > 0 ? "LATE" : "PRESENT";
          }
        } else if (metrics) {
          workingMinutes = metrics.workingMinutes;
          lateMinutes = metrics.lateMinutes;
          earlyMinutes = metrics.earlyMinutes;
          overtimeMinutes = metrics.overtimeMinutes;
          attendanceStatus = metrics.status;
        } else if (shift && checkIn && !flexiblePunching) {
          lateMinutes = calculateLateMinutes(shift.startTime, shift.graceMinutes, checkIn, timeZone);
          attendanceStatus = lateMinutes > 0 ? "LATE" : "PRESENT";
        } else if (checkIn && checkOut) {
          workingMinutes = Math.max(0, minutesBetween(checkIn, checkOut) - breakMinutes - lunchMinutes - pausedMinutes);
        }

        const attendance = await tx.attendance.upsert({
          where: {
            employeeId_date: {
              employeeId: employee.id,
              date: correction.date,
            },
          },
          update: {
            checkIn: checkIn || undefined,
            checkOut: checkOut || undefined,
            workingMinutes,
            lateMinutes,
            earlyMinutes,
            overtimeMinutes,
            breakMinutes,
            lunchMinutes,
            status: attendanceStatus,
            breakDeductionEnabledSnapshot: Boolean(approvalPolicy.breakDeductionEnabled),
            lunchDeductionEnabledSnapshot: Boolean(approvalPolicy.lunchDeductionEnabled),
          },
          create: {
            organizationId,
            employeeId: employee.id,
            branchId: employee.branchId || null,
            shiftId: shift?.id || null,
            date: correction.date,
            checkIn: checkIn || null,
            checkOut: checkOut || null,
            workingMinutes,
            lateMinutes,
            earlyMinutes,
            overtimeMinutes,
            breakMinutes,
            lunchMinutes,
            status: attendanceStatus,
            breakDeductionEnabledSnapshot: Boolean(approvalPolicy.breakDeductionEnabled),
            lunchDeductionEnabledSnapshot: Boolean(approvalPolicy.lunchDeductionEnabled),
          },
        });

        // Link attendance to correction
        await tx.attendanceCorrection.update({
          where: { id: requestId },
          data: { attendanceId: attendance.id },
        });
      }

      const updated = await tx.attendanceCorrection.update({
        where: { id: requestId },
        data: {
          status,
          reviewedBy: reviewerUserId,
          reviewNote: reviewNote || null,
        },
        include: {
          employee: {
            select: { id: true, firstName: true, lastName: true, employeeCode: true },
          },
          attendance: true,
        },
      });

      return updated;
    });

    const day = correction.date.toISOString().slice(0, 10);
    const change = status === "APPROVED" ? ` ${describeChange(previous, reviewed.attendance, await getOrgTimezone(organizationId))}.` : "";
    await auditService.logAction({
      organizationId,
      userId: reviewerUserId,
      action: status === "APPROVED" ? "APPROVE" : "REJECT",
      entity: "ATTENDANCE",
      entityId: reviewed.attendance?.id || correction.attendanceId,
      employeeId: correction.employeeId,
      eventType: `CORRECTION_${status}`,
      details: `Correction request for ${day} ${status.toLowerCase()}.${change} Reason: ${correction.reason}${reviewNote ? `. Review note: ${reviewNote}` : ""}`,
    });

    // Tell the employee how it was decided.
    if (correction.employee?.userId) {
      void notificationService
        .createNotification({
          organizationId,
          userId: correction.employee.userId,
          title: `Regularization ${status.toLowerCase()}`,
          message:
            `Your attendance correction for ${correction.date.toISOString().slice(0, 10)} was ${status.toLowerCase()}.` +
            (reviewNote ? ` Note: ${reviewNote}` : ""),
          type: "REGULARIZATION",
        })
        .catch((err) => console.warn("[CorrectionNotification] Employee alert failed:", err.message));
    }

    return reviewed;
  }
}

module.exports = new CorrectionService();

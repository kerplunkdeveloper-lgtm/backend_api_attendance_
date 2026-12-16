const prisma = require("../config/database");
const notificationDelivery = require("./notification-delivery.service");
const { parsePagination } = require("../utils/pagination");
const { getOrgDateOnly, getOrgTimezone } = require("./attendance.service");
const { getLocalMinutesOfDay, getZonedParts, isOvernightShift, parseTimeToMinutes } = require("../utils/datetime");
const { assertCanReview, visibleToReviewer } = require("../utils/approvalChain");
const { resolveEligibleOvertimeStart } = require("../utils/overtimePolicy");
const webhookService = require("./webhook.service");

class OvertimeService {
  /** Add an approved, audited manager credit for overtime outside a punch request. */
  async createManualAdjustment(organizationId, reviewerUserId, { employeeId, minutes, date, reason, reviewerRole }) {
    const adjustmentMinutes = Number(minutes);
    const note = String(reason || "").trim().slice(0, 1000);
    if (!employeeId || !Number.isInteger(adjustmentMinutes) || adjustmentMinutes < 1 || adjustmentMinutes > 1440) {
      throw Object.assign(new Error("Choose an employee and enter between 1 and 1440 overtime minutes"), { statusCode: 400 });
    }
    if (note.length < 3) throw Object.assign(new Error("Enter a reason with at least 3 characters"), { statusCode: 400 });
    const adjustmentDate = await this._attendanceDate(organizationId, date);
    if (!adjustmentDate) throw Object.assign(new Error("Choose a valid overtime date"), { statusCode: 400 });
    const organizationToday = await this._attendanceDate(organizationId, new Date());
    if (organizationToday && adjustmentDate > organizationToday) {
      throw Object.assign(new Error("Overtime adjustments cannot be dated in the future"), { statusCode: 400 });
    }
    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId, status: { not: "TERMINATED" } },
      select: { id: true, userId: true, firstName: true, lastName: true, user: { select: { role: true } } },
    });
    if (!employee) throw Object.assign(new Error("Employee not found in this organization"), { statusCode: 404 });
    if (employee.userId === reviewerUserId) throw Object.assign(new Error("You cannot add overtime to your own balance"), { statusCode: 403 });
    assertCanReview(employee.user?.role, reviewerRole);

    const result = await prisma.$transaction(async (tx) => {
      const request = await tx.overtimeRequest.create({
        data: {
          organizationId, employeeId, requestedMinutes: adjustmentMinutes,
          approvedMinutes: adjustmentMinutes, plannedDate: adjustmentDate,
          reason: `Manager adjustment: ${note}`, status: "APPROVED", reviewedBy: reviewerUserId,
          reviewNote: note,
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          attendance: { select: { id: true, date: true, overtimeMinutes: true } },
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId, userId: reviewerUserId, employeeId, action: "CREATE",
          entity: "OVERTIME_REQUEST", entityId: request.id,
          eventType: "OVERTIME_MANUAL_ADJUSTMENT",
          details: JSON.stringify({ minutes: adjustmentMinutes, date: adjustmentDate, reason: note }),
        },
      });
      return request;
    });
    if (employee.userId) {
      try {
        await notificationDelivery.create({
          data: {
            organizationId, userId: employee.userId, title: "Overtime hours added",
            message: `${adjustmentMinutes} overtime minutes were added to your approved balance. Reason: ${note}`,
            type: "OVERTIME",
          },
        });
      } catch (error) { console.warn("[OvertimeNotification] Dispatch failed:", error.message); }
    }
    webhookService.dispatch(organizationId, "attendance.updated", {
      overtimeRequestId: result.id, employeeId, status: "APPROVED", approvedMinutes: adjustmentMinutes, adjusted: true,
    }).catch((error) => console.warn("[OvertimeNotification:Webhook] Dispatch failed:", error.message));
    return { success: true, message: "Overtime hours added", request: result };
  }

  /** Parse a calendar date without allowing the server timezone to shift it. */
  async _attendanceDate(organizationId, value) {
    const raw = String(value || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
      const [year, month, day] = raw.split("-").map(Number);
      const date = new Date(Date.UTC(year, month - 1, day));
      if (date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day) return date;
    }
    const instant = new Date(value);
    if (Number.isNaN(instant.getTime())) return null;
    return getOrgDateOnly(organizationId, instant);
  }

  /**
   * Minutes of overtime an employee may legitimately claim for a punch record.
   *
   * When the org requires OT approval, checkout parks the minutes on a pending
   * request and writes 0 to the attendance row, so fall back to the pending
   * request's figure rather than reading the (zeroed) attendance column.
   */
  async _computeEligibleOvertime(attendance) {
    if (attendance.overtimeMinutes > 0) return attendance.overtimeMinutes;

    const autoRaised = await prisma.overtimeRequest.findFirst({
      where: { attendanceId: attendance.id },
      orderBy: { createdAt: "desc" },
      select: { requestedMinutes: true },
    });
    return autoRaised?.requestedMinutes ?? 0;
  }

  /** Start a separately tracked overtime session only after its request is approved. */
  async startOvertimeSession(organizationId, userId, reason) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId } });
    if (!employee) {
      const error = new Error("Employee profile not found");
      error.statusCode = 404;
      throw error;
    }

    const now = new Date();
    const attendanceDate = await getOrgDateOnly(organizationId, now);
    const attendance = await prisma.attendance.findFirst({
      where: { employeeId: employee.id, organizationId, date: attendanceDate },
    });

    if (!attendance?.checkIn || !attendance.checkOut) {
      const error = new Error("Complete your regular punch-in and punch-out before starting overtime");
      error.statusCode = 400;
      throw error;
    }

    const openSession = await prisma.overtimeRequest.findFirst({
      where: { organizationId, employeeId: employee.id, attendanceId: attendance.id, status: "APPROVED", otCheckIn: { not: null }, otCheckOut: null },
    });
    if (openSession) {
      const error = new Error("An overtime session is already running. End it before starting another one.");
      error.statusCode = 400;
      throw error;
    }

    const request = await prisma.overtimeRequest.findFirst({
      where: { organizationId, employeeId: employee.id, attendanceId: attendance.id, status: "APPROVED", otCheckIn: null, otCheckOut: null },
      orderBy: { createdAt: "desc" },
      include: { attendance: { select: { id: true, date: true, checkOut: true } } },
    });
    if (!request) {
      const error = new Error("Overtime approval is required before starting overtime");
      error.statusCode = 403;
      throw error;
    }

    const timezone = await getOrgTimezone(organizationId);
    const plannedStart = parseTimeToMinutes(request.plannedStartTime);
    const plannedEnd = parseTimeToMinutes(request.plannedEndTime);
    const localNow = getLocalMinutesOfDay(now, timezone);
    if (plannedStart !== null && localNow < plannedStart) {
      const error = new Error(`Overtime can start from ${request.plannedStartTime}`);
      error.statusCode = 400;
      throw error;
    }
    if (plannedEnd !== null && localNow >= plannedEnd) {
      const error = new Error(`The approved overtime window ended at ${request.plannedEndTime}`);
      error.statusCode = 400;
      throw error;
    }

    const updated = await prisma.overtimeRequest.update({
      where: { id: request.id },
      data: { otCheckIn: now, ...(reason ? { reason: String(reason).trim() } : {}) },
      include: { attendance: { select: { id: true, date: true, checkOut: true } } },
    });

    return { success: true, message: "Approved overtime started. End it when you finish.", request: updated };
  }

  /** Close a separate overtime session; minutes remain unpaid until reviewed. */
  async endOvertimeSession(organizationId, userId, requestId, reason) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId }, include: { shift: true } });
    if (!employee) {
      const error = new Error("Employee profile not found");
      error.statusCode = 404;
      throw error;
    }

    const request = await prisma.overtimeRequest.findFirst({
      where: { id: requestId, organizationId, employeeId: employee.id, status: "APPROVED", otCheckIn: { not: null }, otCheckOut: null },
    });
    if (!request) {
      const error = new Error("Active overtime session not found");
      error.statusCode = 404;
      throw error;
    }

    const now = new Date();
    const requestedMinutes = Math.floor((now.getTime() - new Date(request.otCheckIn).getTime()) / 60000);
    if (requestedMinutes <= 0) {
      const error = new Error("Overtime must run for at least one minute");
      error.statusCode = 400;
      throw error;
    }

    const approvedLimit = Number(request.approvedMinutes ?? request.requestedMinutes ?? 0);
    // A reviewed limit of 0 is an explicit decision, not a missing value.
    const payableMinutes = Math.min(requestedMinutes, Math.max(0, approvedLimit));
    const updated = await prisma.overtimeRequest.update({
      where: { id: request.id },
      data: {
        requestedMinutes,
        approvedMinutes: payableMinutes,
        otCheckOut: now,
        ...(reason ? { reason: String(reason).trim() } : {}),
      },
      include: { attendance: { select: { id: true, date: true, checkOut: true } } },
    });

    void require("./notification.service").notifyReviewersOfRequest({
      organizationId,
      employeeId: employee.id,
      title: "New overtime session",
      summary: `completed ${requestedMinutes} minute(s) of the approved overtime session.`,
    });

    return { success: true, message: "Overtime ended and sent for approval", request: updated };
  }

  /**
   * Employee requests overtime approval for a specific attendance date
   */
  async requestOvertime(organizationId, userId, payload = {}) {
    let { attendanceId, requestedMinutes, reason, date, hours, startTime, endTime, flexibleShiftRequest, activeShiftRequest } = payload;

    const employee = await prisma.employee.findFirst({ where: { userId, organizationId }, include: { shift: true } });
    if (!employee) {
      const error = new Error("Employee profile not found");
      error.statusCode = 404;
      throw error;
    }

    // New SaaS flow: planned OT must be approved before the employee can start it.
    if (date && startTime && endTime) {
      const dateOnly = await this._attendanceDate(organizationId, date);
      const startMinutes = parseTimeToMinutes(startTime);
      const endMinutes = parseTimeToMinutes(endTime);
      if (!dateOnly || startMinutes === null || endMinutes === null || endMinutes <= startMinutes) {
        const error = new Error("Select a valid overtime date, start time and end time");
        error.statusCode = 400;
        throw error;
      }
      const today = await getOrgDateOnly(organizationId, new Date());
      const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
      if (dateOnly < monthStart) {
        const error = new Error("Only overtime from this month can be submitted late. Older dates must be reviewed by HR.");
        error.statusCode = 400;
        error.code = "PAST_OVERTIME_DATE";
        throw error;
      }

      const attendance = await prisma.attendance.findFirst({
        where: { employeeId: employee.id, organizationId, date: dateOnly },
        include: { shift: true },
      });

      const shift = attendance?.shift || employee.shift;
      const eligibleStartTime = resolveEligibleOvertimeStart(shift);
      if (!eligibleStartTime) {
        const error = new Error("Your assigned shift does not have a valid OT eligible start time. Contact HR or your admin.");
        error.statusCode = 400;
        throw error;
      }
      if (startTime !== eligibleStartTime) {
        const error = new Error(`OT can only be requested from ${eligibleStartTime} for your assigned shift.`);
        error.statusCode = 400;
        throw error;
      }
      const retrospective = dateOnly < today;
      if (retrospective && (!attendance?.checkIn || !attendance?.checkOut)) {
        const error = new Error("A past OT request needs a completed attendance record with both punches.");
        error.statusCode = 400;
        throw error;
      }
      const timezone = await getOrgTimezone(organizationId);
      if (retrospective && endMinutes > getLocalMinutesOfDay(new Date(attendance.checkOut), timezone)) {
        const error = new Error("OT end time cannot be later than your recorded punch-out.");
        error.statusCode = 400;
        throw error;
      }
      if (!retrospective && getLocalMinutesOfDay(new Date(), timezone) >= endMinutes) {
        const error = new Error("The planned overtime window has already ended. Submit your request before it starts or finishes.");
        error.statusCode = 400;
        throw error;
      }

      const existing = await prisma.overtimeRequest.findFirst({
        where: { organizationId, employeeId: employee.id, plannedDate: dateOnly, status: { in: ["PENDING", "APPROVED"] }, otCheckOut: null },
      });
      if (existing) {
        const error = new Error("An overtime request already exists for this day");
        error.statusCode = 400;
        throw error;
      }

      const plannedMinutes = endMinutes - startMinutes;
      const request = await prisma.overtimeRequest.create({
        data: {
          organizationId,
          employeeId: employee.id,
          attendanceId: attendance?.id || null,
          plannedDate: dateOnly,
          requestedMinutes: plannedMinutes,
          plannedStartTime: eligibleStartTime,
          plannedEndTime: endTime,
          reason: reason || "Planned overtime",
          status: "PENDING",
        },
        include: { attendance: { select: { id: true, date: true, checkIn: true, checkOut: true } } },
      });

      void require("./notification.service").notifyReviewersOfRequest({
        organizationId,
        employeeId: employee.id,
        title: "New overtime approval request",
        summary: `requested ${plannedMinutes} minute(s) from ${startTime} to ${endTime}.`,
      });
      return { success: true, message: "Overtime request submitted for approval", request };
    }

    // Employees may request punch-verified OT while a shift is still active.
    // Fixed shifts count from their eligible OT start; flexible shifts count
    // from the time the employee submits the request.
    if (activeShiftRequest === true || flexibleShiftRequest === true) {
      const dateOnly = await this._attendanceDate(organizationId, date);
      const today = await getOrgDateOnly(organizationId, new Date());
      if (!dateOnly || dateOnly.getTime() !== today.getTime() || !endTime) {
        throw Object.assign(new Error("Select today's date and an expected punch-out time"), { statusCode: 400 });
      }

      const attendance = await prisma.attendance.findFirst({
        where: { employeeId: employee.id, organizationId, checkIn: { not: null }, checkOut: null },
        include: { shift: true },
        orderBy: { checkIn: "desc" },
      });
      if (!attendance) {
        throw Object.assign(new Error("This option is available only while a shift is running"), { statusCode: 400 });
      }

      const timezone = await getOrgTimezone(organizationId);
      const now = new Date();
      const currentMinutes = getLocalMinutesOfDay(now, timezone);
      const endMinutes = parseTimeToMinutes(endTime);
      const shift = attendance.shift || employee.shift;
      const isFlexibleShift = Boolean(employee.flexiblePunching || shift?.flexiblePunching);
      let plannedStartTime;
      let plannedMinutes;
      const endAbsolute = endMinutes === null
        ? 0
        : endMinutes + (endMinutes < currentMinutes && currentMinutes - endMinutes > 5 ? 1440 : 0);
      if (isFlexibleShift) {
        const localNow = getZonedParts(now, timezone);
        plannedStartTime = `${String(localNow.hour).padStart(2, "0")}:${String(localNow.minute).padStart(2, "0")}`;
        const startAbsolute = currentMinutes;
        plannedMinutes = endAbsolute - startAbsolute;
      } else {
        plannedStartTime = resolveEligibleOvertimeStart(shift);
        const eligibleMinutes = parseTimeToMinutes(plannedStartTime);
        const shiftStartMinutes = parseTimeToMinutes(shift?.startTime);
        const eligibleOffset = isOvernightShift(shift) && eligibleMinutes !== null && shiftStartMinutes !== null && eligibleMinutes < shiftStartMinutes ? 1440 : 0;
        plannedMinutes = eligibleMinutes === null ? 0 : endAbsolute - eligibleMinutes - eligibleOffset;
      }
      const openShiftHours = (now.getTime() - new Date(attendance.checkIn).getTime()) / 3_600_000;
      if (dateOnly.getTime() !== today.getTime() || openShiftHours < 0 || openShiftHours > 20) {
        throw Object.assign(new Error("Your active shift is outside the overtime request window"), { statusCode: 400 });
      }
      if (!plannedStartTime || endMinutes === null || plannedMinutes <= 0 || plannedMinutes > 20 * 60) {
        throw Object.assign(new Error(isFlexibleShift
          ? "Expected punch-out must be after your OT request and within the next 20 hours"
          : "Expected punch-out must be after your shift's eligible OT start and within the 20-hour request window"), { statusCode: 400 });
      }

      const existing = await prisma.overtimeRequest.findFirst({
        where: { organizationId, employeeId: employee.id, attendanceId: attendance.id, status: { in: ["PENDING", "APPROVED"] } },
      });
      if (existing) {
        throw Object.assign(new Error("An overtime request already exists for this shift"), { statusCode: 400 });
      }

      const request = await prisma.overtimeRequest.create({
        data: {
          organizationId,
          employeeId: employee.id,
          attendanceId: attendance.id,
          plannedDate: attendance.date,
          requestedMinutes: plannedMinutes,
          plannedStartTime,
          plannedEndTime: endTime,
          reason: `SHIFT_PUNCH_OT:${String(reason || "Active shift overtime request").trim()}`,
          status: "PENDING",
        },
        include: { attendance: { select: { id: true, date: true, checkIn: true, checkOut: true } } },
      });

      void require("./notification.service").notifyReviewersOfRequest({
        organizationId,
        employeeId: employee.id,
        title: "New overtime approval request",
        summary: `requested up to ${plannedMinutes} minute(s) during an active shift. Punch-out will verify the actual time.`,
      });
      return { success: true, message: "Overtime request submitted; punch-out will verify the actual time", request };
    }

    if (!requestedMinutes && hours != null) {
      requestedMinutes = Math.round(Number(hours) * 60);
    }

    if (!attendanceId && date) {
      const dateOnly = await this._attendanceDate(organizationId, date);
      if (!dateOnly) {
        const error = new Error("Enter a valid overtime date");
        error.statusCode = 400;
        throw error;
      }
      const byDate = await prisma.attendance.findFirst({
        where: { employeeId: employee.id, organizationId, date: dateOnly },
      });
      attendanceId = byDate?.id;
    }

    if (!requestedMinutes) {
      const error = new Error("attendanceId (or date) and requestedMinutes (or hours) are required");
      error.statusCode = 400;
      throw error;
    }

    if (!attendanceId) {
      const error = new Error("No attendance record was found for the selected date. Punch in and out first, then request overtime.");
      error.statusCode = 404;
      error.code = "ATTENDANCE_NOT_FOUND_FOR_DATE";
      throw error;
    }

    const attendance = await prisma.attendance.findFirst({
      where: { id: attendanceId, employeeId: employee.id, organizationId },
    });
    if (!attendance) {
      const error = new Error("Attendance record not found");
      error.statusCode = 404;
      throw error;
    }
    if (!attendance.checkOut) {
      const error = new Error("Cannot request overtime before punching out");
      error.statusCode = 400;
      throw error;
    }
    const today = await getOrgDateOnly(organizationId, new Date());
    const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    if (attendance.date < monthStart) {
      const error = new Error("Only overtime from this month can be submitted late. Older dates must be reviewed by HR.");
      error.statusCode = 400;
      error.code = "PAST_OVERTIME_DATE";
      throw error;
    }

    // A punch can only be paid once. A rejected request may be corrected and
    // submitted again, but an approved request must never be duplicated.
    const existing = await prisma.overtimeRequest.findFirst({
      where: { attendanceId, status: { in: ["PENDING", "APPROVED"] } },
      orderBy: { createdAt: "desc" },
    });
    if (existing) {
      const error = new Error(
        existing.status === "APPROVED"
          ? "Overtime for this punch has already been approved"
          : "A pending overtime request already exists for this date"
      );
      error.statusCode = 400;
      throw error;
    }

    // Overtime can only be claimed for time actually worked beyond the shift.
    // The worked figure comes from the punch record, so it cannot be inflated.
    const workedOvertime = await this._computeEligibleOvertime(attendance);
    const requested = parseInt(requestedMinutes, 10);

    if (!Number.isFinite(requested) || requested <= 0) {
      const error = new Error("requestedMinutes must be a positive number");
      error.statusCode = 400;
      throw error;
    }

    if (workedOvertime <= 0) {
      const error = new Error("No overtime was recorded for this date");
      error.statusCode = 400;
      throw error;
    }

    if (requested > workedOvertime) {
      const error = new Error(
        `You can claim at most ${workedOvertime} minute(s) of overtime for this date.`
      );
      error.statusCode = 400;
      throw error;
    }

    const request = await prisma.overtimeRequest.create({
      data: {
        organizationId,
        employeeId: employee.id,
        attendanceId,
        requestedMinutes: requested,
        reason: reason || null,
        status: "PENDING",
      },
      include: {
        employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
        attendance: { select: { id: true, date: true, workingMinutes: true, overtimeMinutes: true } },
      },
    });

    void require("./notification.service").notifyReviewersOfRequest({
      organizationId,
      employeeId: employee.id,
      title: "New overtime request",
      summary: `requested ${requested} minute(s) of overtime.`,
    });

    return { success: true, message: "Overtime request submitted for approval", request };
  }

  /**
   * Manager/Admin reviews (approve/reject) an overtime request
   */
  async reviewOvertimeRequest(organizationId, requestId, reviewerUserId, { status, approvedMinutes, reviewNote, reviewerRole }) {
    if (!["APPROVED", "REJECTED"].includes(status)) {
      const error = new Error("Status must be APPROVED or REJECTED");
      error.statusCode = 400;
      throw error;
    }

    const request = await prisma.overtimeRequest.findFirst({
      where: { id: requestId, organizationId },
      include: { attendance: true, employee: { select: { userId: true, user: { select: { role: true } } } } },
    });

    if (!request) {
      const error = new Error("Overtime request not found");
      error.statusCode = 404;
      throw error;
    }
    if (request.status !== "PENDING") {
      const error = new Error(`Request has already been ${request.status.toLowerCase()}`);
      error.statusCode = 400;
      throw error;
    }
    const requestCreatedAt = request.createdAt ? new Date(request.createdAt) : null;
    const requestCreatedDate = requestCreatedAt && !Number.isNaN(requestCreatedAt.getTime())
      ? await getOrgDateOnly(organizationId, requestCreatedAt)
      : null;
    const plannedDate = request.plannedDate ? new Date(request.plannedDate) : null;
    const pastPunchBasedRequest = Boolean(
      requestCreatedDate
      && plannedDate
      && !Number.isNaN(plannedDate.getTime())
      && request.plannedStartTime
      && plannedDate < requestCreatedDate
    );
    const flexibleShiftPunchRequest = /^(SHIFT_PUNCH_OT:|FLEXIBLE_SHIFT_OT:)/.test(String(request.reason || ""));
    if (status === "APPROVED" && request.plannedEndTime && !request.otCheckIn && !pastPunchBasedRequest && !flexibleShiftPunchRequest) {
      const timezone = await getOrgTimezone(organizationId);
      const windowEnd = parseTimeToMinutes(request.plannedEndTime);
      if (windowEnd !== null && getLocalMinutesOfDay(new Date(), timezone) >= windowEnd) {
        const error = new Error(`This overtime request expired at ${request.plannedEndTime} and can no longer be approved.`);
        error.statusCode = 400;
        throw error;
      }
    }
    if (request.employee?.userId && request.employee.userId === reviewerUserId) {
      const error = new Error("You cannot review your own overtime request");
      error.statusCode = 403;
      throw error;
    }
    assertCanReview(request.employee?.user?.role, reviewerRole);

    const hasApprovedMinutes = approvedMinutes !== undefined && approvedMinutes !== null;
    const finalOtMinutes = hasApprovedMinutes
      ? Number(approvedMinutes)
      : Number(request.requestedMinutes);

    if (
      status === "APPROVED" &&
      (!Number.isInteger(finalOtMinutes) || finalOtMinutes < 0)
    ) {
      const error = new Error("approvedMinutes must be a whole number of minutes (0 or more)");
      error.statusCode = 400;
      throw error;
    }

    // Approval can shorten a claim but never grow it: payroll pays these minutes, so a typo or a
    // padded figure here would be paid out even though the punch record never supported it.
    if (status === "APPROVED" && finalOtMinutes > request.requestedMinutes) {
      const error = new Error(`You can approve at most ${request.requestedMinutes} minute(s), the amount requested.`);
      error.statusCode = 400;
      throw error;
    }

    const result = await prisma.$transaction(async (tx) => {
      if (status === "APPROVED" && (
        (!request.otCheckIn && !request.plannedStartTime) ||
        pastPunchBasedRequest ||
        (flexibleShiftPunchRequest && Boolean(request.attendance?.checkOut))
      )) {
        await tx.attendance.update({
          where: { id: request.attendanceId },
          data: { overtimeMinutes: finalOtMinutes },
        });
      } else if (status === "REJECTED" && !request.otCheckIn && !request.plannedStartTime) {
        // Rejection withdraws only the minutes under review. Blanket-zeroing the
        // column also erased overtime that was never part of this request.
        const remaining = Math.max(
          0,
          (request.attendance?.overtimeMinutes || 0) - request.requestedMinutes
        );
        await tx.attendance.update({
          where: { id: request.attendanceId },
          data: { overtimeMinutes: remaining },
        });
      }

      const updated = await tx.overtimeRequest.update({
        where: { id: requestId },
        data: {
          status,
          approvedMinutes: status === "APPROVED" ? finalOtMinutes : null,
          reviewedBy: reviewerUserId,
          reviewNote: flexibleShiftPunchRequest
            ? [request.reviewNote, reviewNote].filter(Boolean).join(" · ") || null
            : reviewNote || null,
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          attendance: { select: { id: true, date: true, overtimeMinutes: true } },
        },
      });

      return { success: true, message: `Overtime request ${status.toLowerCase()}`, request: updated };
    });
    if (request.employee?.userId && prisma.notification?.create) {
      try {
        await notificationDelivery.create({
          data: {
            organizationId,
            userId: request.employee.userId,
            title: `Overtime request ${status.toLowerCase()}`,
            message: `Your overtime request was ${status.toLowerCase()}${reviewNote ? `: ${reviewNote}` : "."}`,
            type: "OVERTIME",
          },
        });
      } catch (error) {
        console.warn("[OvertimeNotification] Dispatch failed:", error.message);
      }
    }
    webhookService.dispatch(organizationId, "attendance.updated", {
      overtimeRequestId: requestId,
      employeeId: request.employeeId,
      status,
      approvedMinutes: status === "APPROVED" ? finalOtMinutes : null,
    }).catch((error) => console.warn("[OvertimeNotification:Webhook] Dispatch failed:", error.message));
    return result;
  }

  /** Update the credited hours and reason on an existing manager adjustment. */
  async updateManualAdjustment(organizationId, reviewerUserId, requestId, { minutes, reason, reviewerRole }) {
    const adjustmentMinutes = Number(minutes);
    const note = String(reason || "").trim().slice(0, 1000);
    if (!Number.isInteger(adjustmentMinutes) || adjustmentMinutes < 1 || adjustmentMinutes > 1440) {
      throw Object.assign(new Error("Enter between 1 and 1440 overtime minutes"), { statusCode: 400 });
    }
    if (note.length < 3) throw Object.assign(new Error("Enter a reason with at least 3 characters"), { statusCode: 400 });
    const request = await prisma.overtimeRequest.findFirst({
      where: { id: requestId, organizationId, status: "APPROVED", reason: { startsWith: "Manager adjustment:" } },
      include: { employee: { select: { id: true, userId: true, user: { select: { role: true } } } } },
    });
    if (!request) throw Object.assign(new Error("Approved manager adjustment not found"), { statusCode: 404 });
    if (request.employee?.userId === reviewerUserId) throw Object.assign(new Error("You cannot edit your own overtime adjustment"), { statusCode: 403 });
    assertCanReview(request.employee?.user?.role, reviewerRole);

    const previousMinutes = Number(request.approvedMinutes ?? request.requestedMinutes ?? 0);
    const result = await prisma.$transaction(async (tx) => {
      const updated = await tx.overtimeRequest.update({
        where: { id: request.id },
        data: {
          requestedMinutes: adjustmentMinutes,
          approvedMinutes: adjustmentMinutes,
          reason: `Manager adjustment: ${note}`,
          reviewNote: note,
          reviewedBy: reviewerUserId,
        },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          attendance: { select: { id: true, date: true, overtimeMinutes: true } },
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId, userId: reviewerUserId, employeeId: request.employeeId,
          action: "UPDATE", entity: "OVERTIME_REQUEST", entityId: request.id,
          eventType: "OVERTIME_MANUAL_ADJUSTMENT_UPDATED",
          details: JSON.stringify({ previousMinutes, minutes: adjustmentMinutes, date: request.plannedDate, reason: note }),
        },
      });
      return updated;
    });
    return { success: true, message: "Manager overtime adjustment updated", request: result };
  }

  /** Cancel an open overtime request or remove an approved OT credit without erasing its audit history. */
  async cancelOvertimeRequest(organizationId, requestId, reviewerUserId, { reason, reviewerRole }) {
    const request = await prisma.overtimeRequest.findFirst({
      where: { id: requestId, organizationId },
      include: { attendance: true, employee: { select: { id: true, userId: true, user: { select: { role: true } } } } },
    });
    if (!request) throw Object.assign(new Error("Overtime request not found"), { statusCode: 404 });
    if (!["PENDING", "APPROVED"].includes(request.status)) {
      throw Object.assign(new Error(`Cannot cancel an overtime request that is already ${request.status.toLowerCase()}`), { statusCode: 409 });
    }
    if (request.employee?.userId === reviewerUserId) {
      throw Object.assign(new Error("You cannot cancel your own overtime request"), { statusCode: 403 });
    }
    assertCanReview(request.employee?.user?.role, reviewerRole);

    const note = String(reason || "Cancelled by manager").trim().slice(0, 1000) || "Cancelled by manager";
    const result = await prisma.$transaction(async (tx) => {
      const claim = await tx.overtimeRequest.updateMany({
        where: { id: requestId, organizationId, status: { in: ["PENDING", "APPROVED"] } },
        data: { status: "CANCELLED", reviewedBy: reviewerUserId, reviewNote: note },
      });
      if (!claim.count) throw Object.assign(new Error("This overtime request was already cancelled or reviewed"), { statusCode: 409 });

      if (request.status === "APPROVED" && request.attendanceId && !request.otCheckIn && !request.plannedStartTime) {
        await tx.attendance.update({ where: { id: request.attendanceId }, data: { overtimeMinutes: 0 } });
      }
      const updated = await tx.overtimeRequest.findUnique({
        where: { id: requestId },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          attendance: { select: { id: true, date: true, overtimeMinutes: true } },
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId, userId: reviewerUserId, employeeId: request.employeeId,
          attendanceId: request.attendanceId, action: "UPDATE", entity: "OVERTIME_REQUEST",
          entityId: requestId, eventType: "OVERTIME_REQUEST_CANCELLED",
          details: JSON.stringify({ previousStatus: request.status, requestedMinutes: request.requestedMinutes, approvedMinutes: request.approvedMinutes, reason: note }),
        },
      });
      return updated;
    });

    if (request.employee?.userId) {
      try {
        await notificationDelivery.create({
          data: {
            organizationId, userId: request.employee.userId, title: "Overtime cancelled",
            message: `Your ${request.status === "APPROVED" ? "approved overtime" : "overtime request"} was cancelled. Reason: ${note}`,
            type: "OVERTIME",
          },
        });
      } catch (error) { console.warn("[OvertimeNotification] Dispatch failed:", error.message); }
    }
    webhookService.dispatch(organizationId, "attendance.updated", {
      overtimeRequestId: requestId, employeeId: request.employeeId, status: "CANCELLED",
      previousStatus: request.status, cancelled: true,
    }).catch((error) => console.warn("[OvertimeNotification:Webhook] Dispatch failed:", error.message));
    return { success: true, message: "Overtime cancelled", request: result };
  }

  /** Correct hours on an already-approved request while retaining an audit trail. */
  async correctApprovedOvertimeRequest(organizationId, requestId, reviewerUserId, { approvedMinutes, reviewNote, reviewerRole }) {
    const request = await prisma.overtimeRequest.findFirst({
      where: { id: requestId, organizationId },
      include: { attendance: true, employee: { select: { id: true, userId: true, user: { select: { role: true } } } } },
    });
    if (!request) {
      const error = new Error("Overtime request not found");
      error.statusCode = 404;
      throw error;
    }
    if (request.status !== "APPROVED") {
      const error = new Error("Only approved overtime requests can be corrected");
      error.statusCode = 400;
      throw error;
    }
    if (request.employee?.userId && request.employee.userId === reviewerUserId) {
      const error = new Error("You cannot correct your own overtime request");
      error.statusCode = 403;
      throw error;
    }
    assertCanReview(request.employee?.user?.role, reviewerRole);

    const correctedMinutes = Number(approvedMinutes);
    if (!Number.isInteger(correctedMinutes) || correctedMinutes < 0 || correctedMinutes > request.requestedMinutes) {
      const error = new Error(`Corrected time must be between 0 and ${request.requestedMinutes} minute(s), the amount requested.`);
      error.statusCode = 400;
      throw error;
    }
    const note = String(reviewNote || "").trim().slice(0, 1000);
    if (note.length < 3) {
      const error = new Error("Enter a reason for correcting approved overtime");
      error.statusCode = 400;
      throw error;
    }
    const previousMinutes = Number(request.approvedMinutes ?? request.requestedMinutes);
    if (correctedMinutes === previousMinutes) {
      const error = new Error("Corrected hours must be different from the current approved hours");
      error.statusCode = 400;
      throw error;
    }

    const result = await prisma.$transaction(async (tx) => {
      if (request.attendanceId && !request.otCheckIn && !request.plannedStartTime) {
        await tx.attendance.update({ where: { id: request.attendanceId }, data: { overtimeMinutes: correctedMinutes } });
      }
      const updated = await tx.overtimeRequest.update({
        where: { id: requestId },
        data: { approvedMinutes: correctedMinutes, reviewedBy: reviewerUserId, reviewNote: note },
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          attendance: { select: { id: true, date: true, overtimeMinutes: true } },
        },
      });
      await tx.auditLog.create({
        data: {
          organizationId,
          userId: reviewerUserId,
          employeeId: request.employeeId,
          attendanceId: request.attendanceId,
          action: "UPDATE",
          entity: "OVERTIME_REQUEST",
          entityId: requestId,
          eventType: "OVERTIME_APPROVAL_CORRECTED",
          details: JSON.stringify({ previousApprovedMinutes: previousMinutes, correctedApprovedMinutes: correctedMinutes, reason: note }),
        },
      });
      return { success: true, message: "Approved overtime corrected", request: updated };
    });

    if (request.employee?.userId) {
      try {
        await notificationDelivery.create({
          data: {
            organizationId,
            userId: request.employee.userId,
            title: "Approved overtime corrected",
            message: `Your approved overtime was corrected from ${previousMinutes} to ${correctedMinutes} minutes. Reason: ${note}`,
            type: "OVERTIME",
          },
        });
      } catch (error) {
        console.warn("[OvertimeNotification] Dispatch failed:", error.message);
      }
    }
    webhookService.dispatch(organizationId, "attendance.updated", {
      overtimeRequestId: requestId,
      employeeId: request.employeeId,
      status: "APPROVED",
      previousApprovedMinutes: previousMinutes,
      approvedMinutes: correctedMinutes,
      corrected: true,
    }).catch((error) => console.warn("[OvertimeNotification:Webhook] Dispatch failed:", error.message));
    return result;
  }

  /**
   * Get all overtime requests for the organization (admin/manager view)
   */
  async getOvertimeRequests(organizationId, query = {}, reviewerRole) {
    const { status, employeeId, page = 1, limit = 50 } = query;
    // Authenticated requests always carry a role. Keep the service usable by
    // legacy callers/tests that do not provide one, while still enforcing the
    // visibility rule whenever a role is known.
    const where = {
      organizationId,
      ...(reviewerRole == null ? {} : visibleToReviewer(reviewerRole)),
    };
    if (status && status !== "ALL") where.status = status;
    if (employeeId) where.employeeId = employeeId;

    const { limit: take, skip, page: curPage } = parsePagination({ page, limit }, { defaultLimit: 50 });

    const [records, total] = await Promise.all([
      prisma.overtimeRequest.findMany({
        where,
        include: {
          employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } },
          attendance: { select: { id: true, date: true, workingMinutes: true, overtimeMinutes: true } },
        },
        orderBy: { createdAt: "desc" },
        take,
        skip,
      }),
      prisma.overtimeRequest.count({ where }),
    ]);

    return { records, total, page: curPage, totalPages: Math.ceil(total / take) };
  }

  /**
   * Get employee's own overtime requests
   */
  async getMyOvertimeRequests(userId, organizationId) {
    const employee = await prisma.employee.findFirst({ where: { userId, organizationId } });
    if (!employee) return [];

    return await prisma.overtimeRequest.findMany({
      take: 500, // safety cap: a person's own history can grow for years
      where: { employeeId: employee.id, organizationId },
      include: { attendance: { select: { id: true, date: true, workingMinutes: true } } },
      orderBy: { createdAt: "desc" },
    });
  }
}

module.exports = new OvertimeService();

const prisma = require("../config/database");
const { presentExitDocumentTemplates } = require("../utils/exitDocumentTemplate");
const { proRataFinalSalary, encashableLeaveDays } = require("../utils/finalSettlementMath");
const notificationService = require("./notification.service");
const auditService = require("./audit.service");
const { getPolicy, getOrgDateOnly } = require("./attendance.service");
const { employeeAvatarUrl, organizationLogoUrl, presentEmployeeImage } = require("../utils/privateMediaUrls");
const { getExitOutcome } = require("../utils/exitOutcome");

const EXIT_ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN", "HR"];
/** Resignations that still need a decision. */
const PENDING_REVIEW_STATUSES = ["RESIGNED", "UNDER_HR_REVIEW"];
/** Approved exits where the employee is still serving notice. */
const ACTIVE_NOTICE_STATUSES = ["NOTICE_PERIOD", "CLEARANCE_IN_PROGRESS", "SETTLEMENT_CALCULATED"];

const httpError = (message, statusCode) => Object.assign(new Error(message), { statusCode });
const notifyExitEmployee = (details) => {
  void notificationService.createNotification(details).catch((error) => {
    console.warn("[Offboarding] Could not notify employee:", error.message);
  });
};

// Standard Departmental Clearances Checklist
const DEFAULT_CLEARANCE_TEMPLATES = [
  {
    department: "IT_ASSETS",
    itemName: "Laptop, Charger & Peripheral Return",
    itemDescription: "Collect company laptop, power adapter, external monitors, and accessories in good condition",
  },
  {
    department: "IT_ASSETS",
    itemName: "Corporate Email & SaaS Access Revocation",
    itemDescription: "Suspend Google Workspace / Microsoft 365, GitHub, VPN, and internal system credentials",
  },
  {
    department: "REPORTING_MANAGER",
    itemName: "Project Handover & Documentation",
    itemDescription: "Handover of active sprint deliverables, client passwords, and code/design assets to designated successor",
  },
  {
    department: "REPORTING_MANAGER",
    itemName: "Manager Exit Clearance Sign-off",
    itemDescription: "Verification that all operational dependencies and KT sessions are 100% completed",
  },
  {
    department: "FINANCE_PAYROLL",
    itemName: "Company Expense & Travel Claim Settlement",
    itemDescription: "Verify all corporate credit cards, travel receipts, and petty cash advances are submitted & settled",
  },
  {
    department: "FINANCE_PAYROLL",
    itemName: "Loans, Salary Advances & Imprest Recovery",
    itemDescription: "Check for outstanding salary advances or employee loans for recovery in F&F",
  },
  {
    department: "HR_OPERATIONS",
    itemName: "Exit Interview Conducted",
    itemDescription: "Complete confidential exit interview feedback questionnaire",
  },
  {
    department: "HR_OPERATIONS",
    itemName: "ID Badge, Access Cards & Health Insurance",
    itemDescription: "Collect physical office RFID badge, parking permit, and initiate group insurance de-enrollment",
  },
  {
    department: "ADMIN_FACILITY",
    itemName: "Office Locker & Pedestal Key Handover",
    itemDescription: "Inspect employee physical workstation, return office locker keys and company property",
  },
];

// Vacates the leaving employee's org chart seats. Failures are logged and self-healed by the chart's reconcile step.
const orgChartSync = async (organizationId, employeeId, exitId, performedById) => {
  try {
    await require("./org-chart-lifecycle.service").onExitCompleted({ organizationId, employeeId, exitId, performedById });
  } catch (error) {
    console.warn("[OrgChart] exit sync failed:", error.message);
  }
};

class OffboardingService {
  /**
   * 1. Initiate Employee Exit (Resignation or Involuntary Termination)
   */
  async initiateExit(organizationId, payload, initiatedByUser) {
    const {
      employeeId,
      exitType = "RESIGNATION",
      resignationDate,
      preferredLastWorkingDate,
      noticePeriodDays = 30,
      reason,
      employeeComments,
      terminateImmediately = false,
    } = payload;

    if (!employeeId || !reason) {
      const error = new Error("employeeId and reason are required");
      error.statusCode = 400;
      throw error;
    }

    const employee = await prisma.employee.findFirst({
      where: { id: employeeId, organizationId },
      include: { user: true, department: true, branch: true },
    });

    if (!employee) {
      const error = new Error("Employee not found in this organization");
      error.statusCode = 404;
      throw error;
    }

    // Check if an active exit request already exists
    const existingExit = await prisma.employeeExit.findFirst({
      where: {
        employeeId,
        organizationId,
        status: { notIn: ["TERMINATED", "SETTLED", "REJECTED", "WITHDRAWN"] },
      },
    });

    if (existingExit) {
      const error = new Error(`An active exit process is already running for this employee (Status: ${existingExit.status})`);
      error.statusCode = 400;
      throw error;
    }

    const resDate = resignationDate ? new Date(resignationDate) : new Date();
    const noticeDays = Number(noticePeriodDays) || 30;

    // Default calculated last working date
    let lwd = preferredLastWorkingDate ? new Date(preferredLastWorkingDate) : new Date(resDate);
    if (!preferredLastWorkingDate) {
      lwd.setDate(lwd.getDate() + noticeDays);
    }

    // HR or an admin acting for someone else. Their own resignation goes through review like anyone's.
    const isSelf = Boolean(initiatedByUser?.employee?.id) && initiatedByUser.employee.id === employeeId;
    const isHrInitiated = !isSelf && ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"].includes(initiatedByUser?.role);
    if (exitType === "TERMINATION" && !isHrInitiated) {
      throw httpError("Only HR or an administrator can initiate termination", 403);
    }
    if (terminateImmediately && exitType !== "TERMINATION") {
      throw httpError("Immediate termination is only available for an involuntary termination", 400);
    }
    if (terminateImmediately && !["SUPER_ADMIN", "COMPANY_ADMIN", "HR"].includes(initiatedByUser?.role)) {
      throw httpError("Only HR or a company administrator can terminate an employee without notice", 403);
    }
    if (terminateImmediately && isSelf) {
      throw httpError("You cannot terminate your own employee account", 403);
    }

    const immediate = Boolean(terminateImmediately) && exitType === "TERMINATION";
    const effectiveDate = immediate ? new Date() : lwd;
    const initialStatus = immediate
      ? "TERMINATED"
      : isHrInitiated && exitType === "TERMINATION" ? "NOTICE_PERIOD" : "RESIGNED";

    // 1. Create Exit Record and map notice-period employees
    const exitRecord = await prisma.$transaction(async (tx) => {
      const created = await tx.employeeExit.create({
        data: {
          organizationId,
          employeeId,
          exitType,
          status: initialStatus,
          resignationDate: resDate,
          preferredLastWorkingDate: effectiveDate,
          approvedLastWorkingDate: isHrInitiated ? effectiveDate : null,
          noticePeriodDays: noticeDays,
          isNoticeWaived: immediate,
          waivedNoticeDays: immediate ? noticeDays : 0,
          reason: reason.trim(),
          employeeComments: employeeComments ? employeeComments.trim() : null,
          hrReviewerId: isHrInitiated ? initiatedByUser.id : null,
          hrReviewedAt: isHrInitiated ? new Date() : null,
          approvedById: immediate ? initiatedByUser.id : null,
          approvedAt: immediate ? new Date() : null,
        },
      });
      if (initialStatus === "NOTICE_PERIOD" || initialStatus === "TERMINATED") {
        await tx.employee.update({
          where: { id: employeeId },
          data: { status: initialStatus, lastWorkingDay: immediate ? effectiveDate : undefined },
        });
      }
      return created;
    });

    // 2. Auto-populate Departmental Clearance Tasks
    for (const item of DEFAULT_CLEARANCE_TEMPLATES) {
      await prisma.employeeClearance.create({
        data: {
          organizationId,
          exitId: exitRecord.id,
          department: item.department,
          itemName: item.itemName,
          itemDescription: item.itemDescription,
          status: "PENDING",
        },
      });
    }

    if (immediate && employee.userId) {
      await prisma.user.update({ where: { id: employee.userId }, data: { isActive: false } });
      await prisma.refreshToken.deleteMany({ where: { userId: employee.userId } });
    }
    // Immediate termination: the seat is vacated now (the box, role and hierarchy stay as an open position).
    if (immediate) await orgChartSync(organizationId, employeeId, exitRecord.id, initiatedByUser?.id);

    if (immediate) {
      await auditService.logAction({
        organizationId,
        userId: initiatedByUser.id,
        action: "TERMINATE",
        entity: "EMPLOYEE",
        entityId: employeeId,
        employeeId,
        branchId: employee.branchId,
        eventType: "EMPLOYEE_TERMINATED_WITHOUT_NOTICE",
        riskLevel: "HIGH",
        reviewStatus: "NOT_REQUIRED",
        details: { reason: reason.trim(), effectiveDate: effectiveDate.toISOString(), noticePeriodDays: noticeDays },
      });
    }

    // 3. Dispatch Notifications
    try {
      if (!isHrInitiated) {
        // Notify Admins about new resignation
        const admins = await prisma.user.findMany({
          where: {
            organizationId,
            role: { in: ["SUPER_ADMIN", "COMPANY_ADMIN", "MANAGER", "HR"] },
          },
          select: { id: true },
        });

        for (const admin of admins) {
          await notificationService.createNotification({
            organizationId,
            userId: admin.id,
            title: "🚨 New Resignation Submitted",
            message: `${employee.firstName} ${employee.lastName || ""} (${employee.employeeCode}) has submitted their resignation. Proposed LWD: ${lwd.toISOString().split("T")[0]}.`,
            type: "SYSTEM",
          });
        }
      }
    } catch (notifErr) {
      console.warn("Notification dispatch failed:", notifErr.message);
    }

    if (immediate && employee.userId) {
      try {
        await notificationService.createNotification({
          organizationId,
          userId: employee.userId,
          title: "Employment terminated",
          message: `Your employment ended effective ${effectiveDate.toISOString().split("T")[0]}. Please contact HR for Full & Final settlement and exit documents.`,
          type: "SYSTEM",
        });
      } catch (notifErr) {
        console.warn("Termination notification failed:", notifErr.message);
      }
    }

    return await this.getExitDetails(organizationId, exitRecord.id);
  }

  /**
   * 2. Resignation review. Managers may forward a resignation; HR and company admins
   * may approve it (the notice period starts) or reject it, or decide directly.
   */
  async reviewResignation(organizationId, exitId, payload, reviewerUser) {
    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: { employee: { include: { user: true } } },
    });

    if (!exit) {
      const error = new Error("Exit record not found");
      error.statusCode = 404;
      throw error;
    }

    const {
      action, // FORWARD (manager), APPROVE or REJECT (HR/admin)
      approvedLastWorkingDate,
      noticePeriodDays,
      isNoticeWaived = false,
      waivedNoticeDays = 0,
      hrNotes,
    } = payload;

    if (!["FORWARD", "APPROVE", "REJECT"].includes(action)) {
      throw httpError("Action must be FORWARD, APPROVE or REJECT", 400);
    }
    if (!PENDING_REVIEW_STATUSES.includes(exit.status)) {
      throw httpError(
        `This exit is already ${exit.status.replace(/_/g, " ").toLowerCase()}, so it cannot be reviewed again`,
        409,
      );
    }
    if (exit.employee?.userId && exit.employee.userId === reviewerUser.id) {
      throw httpError("You cannot review your own resignation", 403);
    }

    const notes = hrNotes ? String(hrNotes).trim() : "";

    if (action === "FORWARD") {
      if (exit.status !== "RESIGNED") throw httpError("This resignation is already waiting for an admin", 409);
      await prisma.employeeExit.update({
        where: { id: exitId },
        data: {
          status: "UNDER_HR_REVIEW",
          hrNotes: notes || exit.hrNotes,
          hrReviewerId: reviewerUser.id,
          hrReviewedAt: new Date(),
        },
      });

      try {
        const admins = await prisma.user.findMany({
          where: { organizationId, role: { in: EXIT_ADMIN_ROLES }, isActive: true },
          select: { id: true },
        });
        const name = `${exit.employee.firstName} ${exit.employee.lastName || ""}`.trim();
        for (const admin of admins) {
          await notificationService.createNotification({
            organizationId,
            userId: admin.id,
            title: "Resignation awaiting your approval",
            message: `HR has reviewed ${name} (${exit.employee.employeeCode})'s resignation and forwarded it for approval.${notes ? ` Notes: ${notes}` : ""}`,
            type: "SYSTEM",
          });
        }
      } catch (notifErr) {
        console.warn("Notification dispatch failed:", notifErr.message);
      }

      return await this.getExitDetails(organizationId, exitId);
    }

    if (!EXIT_ADMIN_ROLES.includes(reviewerUser.role)) {
      throw httpError("Only HR or an admin can approve or reject a resignation. Forward it with your notes instead.", 403);
    }

    // Keep earlier review notes and append the current HR/admin decision notes.
    const reviewerLabel = reviewerUser.role === "HR" ? "HR" : "Admin";
    const combinedNotes = [exit.hrNotes, notes && `${reviewerLabel}: ${notes}`].filter(Boolean).join("\n") || null;

    if (action === "REJECT") {
      await prisma.employeeExit.update({
        where: { id: exitId },
        data: {
          status: "REJECTED",
          hrNotes: combinedNotes || "Resignation request rejected",
          approvedById: reviewerUser.id,
          approvedAt: new Date(),
        },
      });

      if (exit.employee?.user?.id) {
        notifyExitEmployee({
          organizationId,
          userId: exit.employee.user.id,
          title: "Resignation Request Rejected",
          message: `Your resignation request was reviewed and not accepted. Notes: ${notes || "Please connect with HR."}`,
          type: "SYSTEM",
        });
      }

      return await this.getExitDetails(organizationId, exitId);
    }

    // Action === APPROVE
    const approvedLwd = approvedLastWorkingDate
      ? new Date(approvedLastWorkingDate)
      : exit.preferredLastWorkingDate || new Date();
    if (Number.isNaN(approvedLwd.getTime())) throw httpError("Approved last working date is not a valid date", 400);

    await prisma.$transaction(async (tx) => {
      await tx.employeeExit.update({
        where: { id: exitId },
        data: {
          status: "NOTICE_PERIOD",
          approvedLastWorkingDate: approvedLwd,
          noticePeriodDays: noticePeriodDays !== undefined ? Number(noticePeriodDays) : exit.noticePeriodDays,
          isNoticeWaived: Boolean(isNoticeWaived),
          waivedNoticeDays: Number(waivedNoticeDays) || 0,
          hrNotes: combinedNotes,
          approvedById: reviewerUser.id,
          approvedAt: new Date(),
        },
      });
      await tx.employee.update({
        where: { id: exit.employeeId },
        data: { status: "NOTICE_PERIOD" },
      });
    });

    if (exit.employee?.user?.id) {
      const lwdStr = approvedLwd.toISOString().split("T")[0];
      notifyExitEmployee({
        organizationId,
        userId: exit.employee.user.id,
        title: "Resignation Accepted - Notice Period Active",
        message: `Your resignation has been accepted. Your approved Last Working Day (LWD) is ${lwdStr}. Department clearances are now initiated.`,
        type: "SYSTEM",
      });
    }

    return await this.getExitDetails(organizationId, exitId);
  }

  /** Update editable employee-exit details without changing the approval state. */
  async editExitDetails(organizationId, exitId, payload, editorUser) {
    if (!EXIT_ADMIN_ROLES.includes(editorUser?.role)) {
      throw httpError("Only HR or an administrator can edit exit details", 403);
    }

    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: { finalSettlement: { select: { status: true } } },
    });
    if (!exit) throw httpError("Exit record not found", 404);
    if (![...PENDING_REVIEW_STATUSES, "NOTICE_PERIOD", "CLEARANCE_IN_PROGRESS"].includes(exit.status)) {
      throw httpError("Exit details are locked at this stage. Reopen the case before editing.", 409);
    }

    const changes = {};
    const pendingReview = PENDING_REVIEW_STATUSES.includes(exit.status);
    const hasTimelineChanges = ["resignationDate", "preferredLastWorkingDate", "approvedLastWorkingDate", "noticePeriodDays", "isNoticeWaived"]
      .some((key) => Object.prototype.hasOwnProperty.call(payload, key));
    if (hasTimelineChanges && exit.finalSettlement && exit.finalSettlement.status !== "DRAFT") {
      throw httpError("Reopen or recalculate the settlement before changing notice dates", 409);
    }

    if (Object.prototype.hasOwnProperty.call(payload, "reason")) {
      const reason = String(payload.reason || "").trim();
      if (!reason || reason.length > 1000) throw httpError("Reason must contain 1 to 1000 characters", 400);
      changes.reason = reason;
    }
    if (Object.prototype.hasOwnProperty.call(payload, "employeeComments")) {
      const comments = payload.employeeComments == null ? "" : String(payload.employeeComments).trim();
      if (comments.length > 2000) throw httpError("Employee comments cannot exceed 2000 characters", 400);
      changes.employeeComments = comments || null;
    }

    const parseDate = (value, label, optional = false) => {
      if (optional && (value === null || value === "")) return null;
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw httpError(`${label} must be a valid date`, 400);
      }
      const date = new Date(`${value}T00:00:00.000Z`);
      if (date.toISOString().slice(0, 10) !== value) throw httpError(`${label} must be a valid date`, 400);
      if (!value || Number.isNaN(date.getTime())) throw httpError(`${label} must be a valid date`, 400);
      return date;
    };
    if (Object.prototype.hasOwnProperty.call(payload, "noticePeriodDays")) {
      const days = Number(payload.noticePeriodDays);
      if (!Number.isInteger(days) || days < 0 || days > 365) throw httpError("Notice period must be between 0 and 365 whole days", 400);
      changes.noticePeriodDays = days;
    }

    let updateEmployeeLastWorkingDay = null;
    if (pendingReview) {
      if (Object.prototype.hasOwnProperty.call(payload, "resignationDate")) changes.resignationDate = parseDate(payload.resignationDate, "Resignation date");
      if (Object.prototype.hasOwnProperty.call(payload, "preferredLastWorkingDate")) changes.preferredLastWorkingDate = parseDate(payload.preferredLastWorkingDate, "Proposed last working date", true);
      const resignationDate = changes.resignationDate || exit.resignationDate;
      if (changes.preferredLastWorkingDate && changes.preferredLastWorkingDate < resignationDate) {
        throw httpError("Proposed last working date cannot be before the resignation date", 400);
      }
    } else {
      if (Object.prototype.hasOwnProperty.call(payload, "approvedLastWorkingDate")) {
        changes.approvedLastWorkingDate = parseDate(payload.approvedLastWorkingDate, "Approved last working date");
        if (changes.approvedLastWorkingDate < exit.resignationDate) throw httpError("Approved last working date cannot be before the resignation date", 400);
        updateEmployeeLastWorkingDay = changes.approvedLastWorkingDate;
      }
      if (Object.prototype.hasOwnProperty.call(payload, "isNoticeWaived")) {
        if (typeof payload.isNoticeWaived !== "boolean") throw httpError("Notice waiver must be true or false", 400);
        changes.isNoticeWaived = payload.isNoticeWaived;
      }
    }

    if (!Object.keys(changes).length) throw httpError("Choose at least one detail to update", 400);

    const updated = await prisma.$transaction(async (tx) => {
      const record = await tx.employeeExit.update({ where: { id: exitId }, data: changes });
      if (updateEmployeeLastWorkingDay) {
        await tx.employee.update({ where: { id: exit.employeeId }, data: { lastWorkingDay: updateEmployeeLastWorkingDay } });
      }
      return record;
    });

    await auditService.logAction({
      organizationId,
      userId: editorUser.id,
      action: "UPDATE",
      entity: "EMPLOYEE_EXIT",
      entityId: exitId,
      employeeId: exit.employeeId,
      eventType: "OFFBOARDING_DETAILS_UPDATED",
      details: { fields: Object.keys(changes), before: Object.fromEntries(Object.keys(changes).map((key) => [key, exit[key]])), after: changes },
    });

    return this.getExitDetails(organizationId, updated.id);
  }

  /**
   * Employee withdraws their own resignation while it is still under review.
   */
  async withdrawExit(organizationId, exitId, user) {
    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: { employee: true },
    });
    if (!exit) throw httpError("Exit record not found", 404);
    if (!exit.employee || exit.employee.userId !== user.id) {
      throw httpError("You can only withdraw your own resignation", 403);
    }
    if (exit.exitType !== "RESIGNATION" || !PENDING_REVIEW_STATUSES.includes(exit.status)) {
      throw httpError("Only a resignation that is still under review can be withdrawn. Contact HR after approval.", 409);
    }

    await prisma.employeeExit.update({ where: { id: exitId }, data: { status: "WITHDRAWN" } });

    try {
      const reviewers = await prisma.user.findMany({
        where: { organizationId, role: { in: [...EXIT_ADMIN_ROLES, "MANAGER", "HR"] }, isActive: true },
        select: { id: true },
      });
      const name = `${exit.employee.firstName} ${exit.employee.lastName || ""}`.trim();
      for (const reviewer of reviewers) {
        await notificationService.createNotification({
          organizationId,
          userId: reviewer.id,
          title: "Resignation withdrawn",
          message: `${name} (${exit.employee.employeeCode}) withdrew their resignation.`,
          type: "SYSTEM",
        });
      }
    } catch (notifErr) {
      console.warn("Notification dispatch failed:", notifErr.message);
    }

    return await this.getExitDetails(organizationId, exitId);
  }

  /**
   * Who is serving notice right now, when each person leaves, and how many resignations are
   * waiting for HR or for an admin. Employee status is the source of truth for "in notice".
   */
  async getNoticeSummary(organizationId) {
    const today = await getOrgDateOnly(organizationId);
    const [employees, awaitingHrReview, awaitingAdminApproval] = await Promise.all([
      prisma.employee.findMany({
        where: { organizationId, deletedAt: null, status: "NOTICE_PERIOD" },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          employeeCode: true,
          department: { select: { name: true } },
          exits: {
            where: { status: { in: ACTIVE_NOTICE_STATUSES } },
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { id: true, exitType: true, status: true, approvedLastWorkingDate: true },
          },
        },
      }),
      prisma.employeeExit.count({ where: { organizationId, status: "RESIGNED" } }),
      prisma.employeeExit.count({ where: { organizationId, status: "UNDER_HR_REVIEW" } }),
    ]);

    const rows = employees
      .map((employee) => {
        const exit = employee.exits[0] || null;
        const lwd = exit?.approvedLastWorkingDate ? new Date(exit.approvedLastWorkingDate) : null;
        return {
          employeeId: employee.id,
          name: `${employee.firstName} ${employee.lastName || ""}`.trim(),
          employeeCode: employee.employeeCode,
          department: employee.department?.name || null,
          exitId: exit?.id || null,
          exitType: exit?.exitType || null,
          exitStatus: exit?.status || null,
          lastWorkingDate: lwd ? lwd.toISOString().slice(0, 10) : null,
          daysLeft: lwd ? Math.round((lwd.getTime() - today.getTime()) / 86400000) : null,
        };
      })
      .sort((a, b) => (a.daysLeft ?? Infinity) - (b.daysLeft ?? Infinity));

    return {
      inNoticeCount: rows.length,
      endingWithin7Days: rows.filter((r) => r.daysLeft !== null && r.daysLeft >= 0 && r.daysLeft <= 7).length,
      pastLastWorkingDay: rows.filter((r) => r.daysLeft !== null && r.daysLeft < 0).length,
      awaitingHrReview,
      awaitingAdminApproval,
      employees: rows,
    };
  }

  /**
   * 3. Get Exit Pipeline List
   */
  async getExitList(organizationId, filters = {}) {
    const { status, search, branchId } = filters;
    const where = { organizationId };

    if (status && status !== "ALL") {
      where.status = status;
    }

    if (search || branchId) {
      where.employee = {
        ...(search ? {
          OR: [
            { firstName: { contains: search, mode: "insensitive" } },
            { lastName: { contains: search, mode: "insensitive" } },
            { employeeCode: { contains: search, mode: "insensitive" } },
          ],
        } : {}),
        ...(branchId ? { branchId } : {}),
      };
    }

    const exits = await prisma.employeeExit.findMany({
      where,
      include: {
        employee: {
          include: {
            user: { select: { email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
            department: { select: { name: true } },
            branch: { select: { name: true } },
          },
        },
        clearances: true,
        finalSettlement: true,
        interview: true,
      },
      orderBy: { createdAt: "desc" },
    });

    return exits.map((exit) => {
      const totalClearances = exit.clearances.length;
      const clearedCount = exit.clearances.filter((c) => ["CLEARED", "WAIVED"].includes(c.status)).length;
      const clearanceProgress = totalClearances > 0 ? Math.round((clearedCount / totalClearances) * 100) : 100;

      return {
        ...exit,
        // Private avatar storage keys stay on the server; the presenter returns
        // an authenticated file endpoint URL for the client to load.
        employee: presentEmployeeImage(exit.employee),
        metrics: {
          totalClearances,
          clearedCount,
          pendingClearances: totalClearances - clearedCount,
          clearanceProgress,
          hasSettlement: Boolean(exit.finalSettlement),
          settlementStatus: exit.finalSettlement?.status || "NOT_GENERATED",
          netSettlementPayable: exit.finalSettlement ? Number(exit.finalSettlement.netPayable) : null,
        },
      };
    });
  }

  /**
   * 4. Get Exit Details
   */
  async getExitDetails(organizationId, exitId) {
    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: {
        employee: {
          include: {
            user: { select: { id: true, email: true, role: true, avatarUrl: true, avatarStorageKey: true } },
            department: true,
            branch: true,
            shift: true,
            salaryStructure: true,
            leaveBalances: { include: { leaveType: true } },
            assignedAssets: true,
          },
        },
        clearances: { orderBy: [{ department: "asc" }, { createdAt: "asc" }] },
        interview: true,
        finalSettlement: true,
      },
    });

    if (!exit) {
      const error = new Error("Exit record not found");
      error.statusCode = 404;
      throw error;
    }

    const totalClearances = exit.clearances.length;
    const clearedCount = exit.clearances.filter((c) => ["CLEARED", "WAIVED"].includes(c.status)).length;
    const clearanceProgress = totalClearances > 0 ? Math.round((clearedCount / totalClearances) * 100) : 100;
    const allClearancesApproved = totalClearances > 0 && clearedCount === totalClearances;

    // Group clearances by department
    const clearancesByDept = {};
    for (const c of exit.clearances) {
      if (!clearancesByDept[c.department]) clearancesByDept[c.department] = [];
      clearancesByDept[c.department].push(c);
    }

    return {
      ...exit,
      employee: presentEmployeeImage(exit.employee),
      metrics: {
        totalClearances,
        clearedCount,
        pendingClearances: totalClearances - clearedCount,
        clearanceProgress,
        allClearancesApproved,
      },
      clearancesByDept,
    };
  }

  /**
   * 5. Update Department Clearance Item
   */
  async updateClearanceItem(organizationId, exitId, clearanceId, payload, reviewerUser) {
    const clearance = await prisma.employeeClearance.findFirst({
      where: { id: clearanceId, exitId, organizationId },
    });

    if (!clearance) {
      const error = new Error("Clearance item not found");
      error.statusCode = 404;
      throw error;
    }

    const { status, recoveryAmount = 0, remarks } = payload;
    const parentExit = await prisma.employeeExit.findFirst({ where: { id: exitId, organizationId }, select: { status: true } });
    if (!parentExit || !ACTIVE_NOTICE_STATUSES.includes(parentExit.status)) {
      throw httpError("Clearances start after the resignation is approved", 409);
    }

    if (!["PENDING", "CLEARED", "RECOVERABLE_DUE", "WAIVED"].includes(status)) {
      const error = new Error("Invalid clearance status");
      error.statusCode = 400;
      throw error;
    }

    const reviewerName = reviewerUser.employee
      ? `${reviewerUser.employee.firstName} ${reviewerUser.employee.lastName || ""}`.trim()
      : reviewerUser.email;

    const updated = await prisma.employeeClearance.update({
      where: { id: clearanceId },
      data: {
        status,
        recoveryAmount: Number(recoveryAmount) || 0,
        remarks: remarks !== undefined ? remarks : clearance.remarks,
        clearedBy: ["CLEARED", "WAIVED"].includes(status) ? reviewerName : null,
        clearedAt: ["CLEARED", "WAIVED"].includes(status) ? new Date() : null,
      },
    });

    // Check if exit status should advance to CLEARANCE_IN_PROGRESS or SETTLEMENT_CALCULATED
    const allClearances = await prisma.employeeClearance.findMany({ where: { exitId } });
    const allCleared = allClearances.every((c) => ["CLEARED", "WAIVED"].includes(c.status));

    const exit = await prisma.employeeExit.findUnique({ where: { id: exitId } });
    if (exit && exit.status === "NOTICE_PERIOD") {
      await prisma.employeeExit.update({
        where: { id: exitId },
        data: { status: "CLEARANCE_IN_PROGRESS" },
      });
    }

    return updated;
  }

  /**
   * 6. Save Exit Interview Feedback
   */
  async saveExitInterview(organizationId, exitId, payload, reviewerUser) {
    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
    });

    if (!exit) {
      const error = new Error("Exit record not found");
      error.statusCode = 404;
      throw error;
    }

    const {
      reasonCategory,
      feedbackRatings,
      whatWeDidWell,
      whatCanWeImprove,
      wouldRecommendCompany = true,
      notes,
    } = payload;

    const interviewerName = reviewerUser.employee
      ? `${reviewerUser.employee.firstName} ${reviewerUser.employee.lastName || ""}`.trim()
      : reviewerUser.email;

    const interview = await prisma.exitInterview.upsert({
      where: { exitId },
      create: {
        organizationId,
        exitId,
        reasonCategory,
        feedbackRatings: feedbackRatings || {},
        whatWeDidWell,
        whatCanWeImprove,
        wouldRecommendCompany: Boolean(wouldRecommendCompany),
        conductedBy: interviewerName,
        conductedAt: new Date(),
        notes,
      },
      update: {
        reasonCategory,
        feedbackRatings: feedbackRatings || {},
        whatWeDidWell,
        whatCanWeImprove,
        wouldRecommendCompany: Boolean(wouldRecommendCompany),
        conductedBy: interviewerName,
        conductedAt: new Date(),
        notes,
      },
    });

    return interview;
  }

  /**
   * 7. Calculate Full & Final (F&F) Settlement
   * Connects to payroll, attendance, remaining leave balances, and clearances:
   *   Final Salary
   *   + Overtime
   *   + Leave Encashment
   *   + Reimbursements
   *   + Other Earnings
   *   - LOP
   *   - Loan/Advance
   *   - Notice Shortfall
   *   - Asset/Other Recoveries
   *   = Net Final Settlement
   */
  async calculateFinalSettlement(organizationId, exitId, customOverrides = {}) {
    const nonNegativeOverrides = [
      "finalSalaryPayable", "overtimePay", "leaveEncashmentDays", "pendingReimbursements", "gratuityOrBonus", "otherEarnings",
      "lopDays", "lopDeduction", "noticeShortfallDeduction", "assetRecoveryAmount",
      "loanOrAdvanceRecovery", "statutoryDeductions", "otherDeductions",
    ];
    for (const field of nonNegativeOverrides) {
      if (customOverrides[field] === undefined) continue;
      const value = Number(customOverrides[field]);
      if (!Number.isFinite(value) || value < 0) {
        throw httpError(`${field} must be a valid non-negative number`, 400);
      }
    }

    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: {
        employee: {
          include: {
            salaryStructure: true,
            leaveBalances: { include: { leaveType: true } },
            expenses: { where: { status: "APPROVED", payslipId: null } },
          },
        },
        clearances: true,
        finalSettlement: { select: { status: true } },
      },
    });

    if (!exit) {
      const error = new Error("Exit record not found");
      error.statusCode = 404;
      throw error;
    }

    if (exit.finalSettlement?.status === "DISBURSED") {
      const error = new Error("This settlement has already been disbursed and can no longer be recalculated.");
      error.statusCode = 409;
      throw error;
    }

    const { employee } = exit;
    const salary = employee.salaryStructure;

    // Never settle on an invented salary: payroll refuses the same case.
    if (!salary && customOverrides.finalSalaryPayable === undefined) {
      const error = new Error(
        `No salary structure is set for ${employee.firstName} (${employee.employeeCode}). Set their CTC first, or enter the final salary manually.`
      );
      error.statusCode = 422;
      throw error;
    }

    // Base salary drives the daily rate (leave encashment, notice shortfall); the final month pays the full gross.
    const baseSalary = salary ? Number(salary.baseSalary) : 0;
    const monthlyGross = salary
      ? baseSalary + Number(salary.hra || 0) + Number(salary.transport || 0) + Number(salary.special || 0) + Number(salary.otherAllowance || 0)
      : 0;

    const policy = await getPolicy(organizationId);
    const standardWorkingDays = policy.workingDaysPerMonth || 26;
    const dailyRate = Math.round((baseSalary / standardWorkingDays) * 100) / 100;

    // 1. Calculate Worked Days in Final Month
    const lwd = exit.approvedLastWorkingDate || exit.preferredLastWorkingDate || new Date();
    const finalMonth = proRataFinalSalary(monthlyGross, lwd);
    const workedDaysInFinalMonth = finalMonth.days;
    const calculatedFinalSalary = finalMonth.amount;

    // 2. Overtime Pay. Only cash minutes from an approved monthly allocation
    // are payable here; permission, leave, and comp-off allocations are already
    // credited as separate entitlements. Skip OT already included in a finalized
    // payroll slip to avoid paying the same hours twice.
    let calculatedOvertimePay = 0;
    const finalMonthNumber = new Date(lwd).getUTCMonth() + 1;
    const finalYear = new Date(lwd).getUTCFullYear();
    if (policy.otCashPayoutEnabled !== false && prisma.overtimeAllocation?.findUnique) {
      const allocation = await prisma.overtimeAllocation.findUnique({
        where: { employeeId_month_year: { employeeId: employee.id, month: finalMonthNumber, year: finalYear } },
        select: {
          status: true,
          cashMinutes: true,
          settledCashMinutes: true,
        },
      });
      if (allocation && (allocation.status === "APPROVED" || allocation.settledCashMinutes != null)) {
        const cashMinutes = Math.max(0, Number(allocation.settledCashMinutes ?? allocation.cashMinutes ?? 0));
        let alreadyPaid = false;
        if (cashMinutes > 0 && prisma.payslip?.findFirst) {
          const paidSlip = await prisma.payslip.findFirst({
            where: {
              organizationId,
              employeeId: employee.id,
              month: finalMonthNumber,
              year: finalYear,
              status: { in: ["APPROVED", "DISBURSED"] },
            },
            select: { id: true },
          });
          alreadyPaid = Boolean(paidSlip);
        }
        if (!alreadyPaid) {
          const hourlyRate = dailyRate / 8;
          const overtimeMultiplier = Number(salary?.overtimeRate) || 1.5;
          calculatedOvertimePay = Math.round((cashMinutes / 60) * hourlyRate * overtimeMultiplier * 100) / 100;
        }
      }
    }
    const overtimePay = customOverrides.overtimePay !== undefined
      ? Number(customOverrides.overtimePay)
      : calculatedOvertimePay;

    // 3. Leave Encashment
    // Find unutilized paid leave balance (e.g. Privilege Leave / Paid Leave / Annual Leave)
    const availableLeaves = encashableLeaveDays(employee.leaveBalances, new Date(lwd).getUTCFullYear());
    const leaveEncashmentDays = customOverrides.leaveEncashmentDays !== undefined
      ? Number(customOverrides.leaveEncashmentDays)
      : availableLeaves;
    const leaveEncashmentAmount = Math.round(leaveEncashmentDays * dailyRate * 100) / 100;

    // 4. Pending Reimbursements (approved expense claims not yet paid in payslip)
    const pendingExpensesTotal = employee.expenses.reduce(
      (sum, exp) => sum + Number(exp.amount),
      0
    );
    const pendingReimbursements = customOverrides.pendingReimbursements !== undefined
      ? Number(customOverrides.pendingReimbursements)
      : pendingExpensesTotal;

    // 5. Asset Recovery Amount (summed from clearances flagged as RECOVERABLE_DUE)
    const assetRecoveryCalculated = exit.clearances.reduce(
      (sum, cl) => sum + Number(cl.recoveryAmount || 0),
      0
    );
    const assetRecoveryAmount = customOverrides.assetRecoveryAmount !== undefined
      ? Number(customOverrides.assetRecoveryAmount)
      : assetRecoveryCalculated;

    // 6. Notice Shortfall Recovery
    // If notice was not waived and employee preferred LWD was earlier than mandatory notice
    let noticeShortfallDays = 0;
    let calculatedNoticeShortfallDeduction = 0;
    if (!exit.isNoticeWaived && exit.approvedLastWorkingDate && exit.resignationDate) {
      const actualNoticeDays = Math.ceil(
        (new Date(exit.approvedLastWorkingDate).getTime() - new Date(exit.resignationDate).getTime()) / (1000 * 60 * 60 * 24)
      );
      if (actualNoticeDays < exit.noticePeriodDays) {
        noticeShortfallDays = exit.noticePeriodDays - actualNoticeDays;
        calculatedNoticeShortfallDeduction = Math.round(noticeShortfallDays * dailyRate * 100) / 100;
      }
    }
    const noticeShortfallDeduction = customOverrides.noticeShortfallDeduction !== undefined
      ? Number(customOverrides.noticeShortfallDeduction)
      : calculatedNoticeShortfallDeduction;

    // Apply any custom overrides
    const finalSalaryPayable = customOverrides.finalSalaryPayable !== undefined ? Number(customOverrides.finalSalaryPayable) : calculatedFinalSalary;
    const gratuityOrBonus = customOverrides.gratuityOrBonus !== undefined ? Number(customOverrides.gratuityOrBonus) : 0;
    const otherEarnings = customOverrides.otherEarnings !== undefined ? Number(customOverrides.otherEarnings) : 0;

    const lopDays = customOverrides.lopDays !== undefined ? Number(customOverrides.lopDays) : 0;
    const lopDeduction = customOverrides.lopDeduction !== undefined ? Number(customOverrides.lopDeduction) : Math.round(lopDays * dailyRate * 100) / 100;
    const loanService = require("./loan.service");
    const outstandingLoans = await loanService.outstandingForEmployee(organizationId, employee.id);
    const loanOrAdvanceRecovery = customOverrides.loanOrAdvanceRecovery !== undefined
      ? Number(customOverrides.loanOrAdvanceRecovery)
      : outstandingLoans;
    const statutoryDeductions = customOverrides.statutoryDeductions !== undefined ? Number(customOverrides.statutoryDeductions) : Math.round((salary ? Number(salary.pf || 0) + Number(salary.professionalTax || 0) : 0) * finalMonth.ratio);
    const otherDeductions = customOverrides.otherDeductions !== undefined ? Number(customOverrides.otherDeductions) : 0;

    // Totals
    const grossEarnings = Math.round(
      (finalSalaryPayable + overtimePay + leaveEncashmentAmount + pendingReimbursements + gratuityOrBonus + otherEarnings) * 100
    ) / 100;

    const totalDeductions = Math.round(
      (lopDeduction + noticeShortfallDeduction + assetRecoveryAmount + loanOrAdvanceRecovery + statutoryDeductions + otherDeductions) * 100
    ) / 100;

    const netPayable = Math.round((grossEarnings - totalDeductions) * 100) / 100;

    // Recalculation and disbursal both lock the exit row first, so they cannot interleave:
    // a statement that was disbursed while these figures were being worked out is left alone.
    const settlement = await prisma.$transaction(async (tx) => {
      await tx.employeeExit.updateMany({ where: { id: exitId, organizationId }, data: { updatedAt: new Date() } });
      const current = await tx.finalSettlement.findUnique({ where: { exitId }, select: { status: true } });
      if (current?.status === "DISBURSED") {
        throw httpError("This settlement has already been disbursed and can no longer be recalculated.", 409);
      }
      const saved = await tx.finalSettlement.upsert({
      where: { exitId },
      create: {
        organizationId,
        exitId,
        employeeId: employee.id,
        workedDaysInFinalMonth,
        finalSalaryPayable,
        overtimePay,
        leaveEncashmentDays,
        leaveEncashmentAmount,
        pendingReimbursements,
        gratuityOrBonus,
        otherEarnings,
        lopDays,
        lopDeduction,
        noticeShortfallDays,
        noticeShortfallDeduction,
        assetRecoveryAmount,
        loanOrAdvanceRecovery,
        statutoryDeductions,
        otherDeductions,
        grossEarnings,
        totalDeductions,
        netPayable,
        status: "DRAFT",
      },
      update: {
        workedDaysInFinalMonth,
        finalSalaryPayable,
        overtimePay,
        leaveEncashmentDays,
        leaveEncashmentAmount,
        pendingReimbursements,
        gratuityOrBonus,
        otherEarnings,
        lopDays,
        lopDeduction,
        noticeShortfallDays,
        noticeShortfallDeduction,
        assetRecoveryAmount,
        loanOrAdvanceRecovery,
        statutoryDeductions,
        otherDeductions,
        grossEarnings,
        totalDeductions,
        netPayable,
      },
      });

      // Advance exit status to SETTLEMENT_CALCULATED; closed, withdrawn and rejected cases keep theirs.
      await tx.employeeExit.updateMany({
        where: { id: exitId, organizationId, status: { notIn: ["SETTLED", "TERMINATED", "WITHDRAWN", "REJECTED"] } },
        data: { status: "SETTLEMENT_CALCULATED" },
      });
      return saved;
    });

    return settlement;
  }

  /**
   * 8. Disburse Settlement and Terminate Employee
   */
  async disburseSettlementAndTerminate(organizationId, exitId, payload, adminUser) {
    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: {
        employee: { include: { user: true } },
        finalSettlement: true,
      },
    });

    if (!exit) {
      const error = new Error("Exit record not found");
      error.statusCode = 404;
      throw error;
    }

    if (["SETTLED", "TERMINATED"].includes(exit.status)) {
      const error = new Error("This employee exit has already been completed.");
      error.statusCode = 409;
      throw error;
    }
    if (["WITHDRAWN", "REJECTED"].includes(exit.status)) {
      const error = new Error("This exit was withdrawn or rejected, so it cannot be completed.");
      error.statusCode = 409;
      throw error;
    }

    const skipSettlement = payload?.skipSettlement === true;

    if (!exit.finalSettlement && !skipSettlement) {
      const error = new Error("Final settlement has not been calculated yet");
      error.statusCode = 400;
      throw error;
    }

    if (exit.finalSettlement && skipSettlement) {
      const error = new Error("A final settlement exists. Disburse it or keep the exit open for settlement processing.");
      error.statusCode = 409;
      throw error;
    }

    if (exit.finalSettlement?.status === "DISBURSED") {
      const error = new Error("This settlement has already been disbursed.");
      error.statusCode = 409;
      throw error;
    }

    const loanService = require("./loan.service");
    const { paymentReference, remarks, expectedNetPayable } = payload || {};
    const adminName = adminUser.employee
      ? `${adminUser.employee.firstName} ${adminUser.employee.lastName || ""}`.trim()
      : adminUser.email;

    // One transaction: a failure part-way must never leave a disbursed settlement on a still-active employee.
    const now = new Date();
    const outcome = getExitOutcome(exit.exitType);
    const [updatedSettlement, updatedExit] = await prisma.$transaction(async (tx) => {
      // Claim the exit first: of two simultaneous confirmations only one gets past this row.
      const claim = await tx.employeeExit.updateMany({
        where: { id: exitId, organizationId, status: { notIn: ["SETTLED", "TERMINATED", "WITHDRAWN", "REJECTED"] } },
        data: { status: outcome.exitStatus },
      });
      if (!claim.count) {
        const error = new Error("This employee exit has already been completed.");
        error.statusCode = 409;
        throw error;
      }
      const settlement = skipSettlement ? null : await tx.finalSettlement.update({
        where: { exitId },
        data: {
          status: "DISBURSED",
          approvedBy: adminName,
          approvedAt: now,
          disbursedAt: now,
          // Never invent a bank reference: blank stays blank until a real one is known.
          paymentReference: paymentReference?.trim() || null,
          remarks: remarks ? remarks.trim() : null,
        },
      });
      // Compared inside the transaction, against the row just marked paid: the amount the approver
      // was looking at must be the amount recorded. Throwing rolls the whole disbursal back.
      if (settlement && expectedNetPayable !== undefined
        && !(Math.abs(Number(expectedNetPayable) - Number(settlement.netPayable)) < 0.005)) {
        const error = new Error("The settlement amount changed after this screen was loaded. Review it and confirm again.");
        error.statusCode = 409;
        throw error;
      }
      const closedExit = await tx.employeeExit.update({
        where: { id: exitId },
        data: {
          status: outcome.exitStatus,
          ...(skipSettlement && remarks?.trim()
            ? { hrNotes: [exit.hrNotes, `Exit completed without final settlement: ${remarks.trim()}`].filter(Boolean).join("\n") }
            : {}),
        },
      });
      await tx.employee.update({ where: { id: exit.employeeId }, data: { status: outcome.employeeStatus } });

      // Loans recovered through this settlement are settled; leaving them open would keep a ghost balance.
      if (settlement) {
        const outstanding = await loanService.outstandingForEmployee(organizationId, exit.employeeId, tx);
        if (outstanding > 0 && Number(settlement.loanOrAdvanceRecovery) >= outstanding) {
          await tx.loanAdvance.updateMany({
            where: { organizationId, employeeId: exit.employeeId, status: "APPROVED" },
            data: { status: "CLOSED", outstanding: 0 },
          });
        }
      }
      return [settlement, closedExit];
    });

    // The chart must never fail the exit: if this errors, the next chart load reconciles the same way.
    await orgChartSync(organizationId, exit.employeeId, exitId, adminUser?.id);

    // 4. Deactivate User Account & Invalidate Tokens
    if (exit.employee?.userId) {
      await prisma.user.update({
        where: { id: exit.employee.userId },
        data: { isActive: false },
      });

      // Clear any refresh tokens
      await prisma.refreshToken.deleteMany({
        where: { userId: exit.employee.userId },
      });

      // Send farewell notification
      try {
        await notificationService.createNotification({
          organizationId,
          userId: exit.employee.userId,
          title: `Exit completed — ${outcome.label.toLowerCase()}`,
          message: skipSettlement
            ? `Your exit is recorded as ${outcome.label.toLowerCase()}. Full & Final settlement has not been processed; please contact HR if you have questions.`
            : `Your Full & Final settlement of ₹${Number(updatedSettlement.netPayable).toLocaleString("en-IN")} has been processed. Your exit is recorded as ${outcome.label.toLowerCase()}; exit documents are now available.`,
          type: "SYSTEM",
        });
      } catch (err) {
        console.warn("Notification error:", err.message);
      }
    }

    return {
      success: true,
      message: skipSettlement
        ? `Employee exit completed as ${outcome.label.toLowerCase()} without a final settlement`
        : outcome.exitStatus === "TERMINATED"
        ? "Settlement disbursed and employee marked as terminated"
        : outcome.exitStatus === "SETTLED" && outcome.label === "RELIEVED"
          ? "Settlement disbursed and employee marked as relieved"
          : "Settlement disbursed and employee separation completed",
      settlement: updatedSettlement,
      exit: updatedExit,
    };
  }

  /**
   * Rehire a former employee. Starts a normal onboarding invitation prefilled from the
   * old employee, so the person joins again with a new joining date, salary and employee
   * code. The old employee record, exit case and interview stay untouched as history.
   */
  async rehireFromExit(organizationId, exitId, payload = {}, actor = {}) {
    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: { employee: { include: { user: { select: { id: true, email: true } }, salaryStructure: true } } },
    });
    if (!exit) throw Object.assign(new Error("Exit record not found"), { statusCode: 404 });
    if (!["SETTLED", "TERMINATED"].includes(exit.status)) {
      throw Object.assign(new Error("Only employees who have been relieved can be rehired. Complete the settlement first."), { statusCode: 409 });
    }
    const employee = exit.employee;
    const oldUser = employee.user;
    const email = String(payload.email || (oldUser?.email && !oldUser.email.endsWith("@deleted.workpulse.local") ? oldUser.email : "") || employee.workEmail || "").trim().toLowerCase();
    if (!email) throw Object.assign(new Error("Enter the email address the employee will use to sign in."), { statusCode: 400 });

    const alreadyRejoined = await prisma.onboardingCandidate.findFirst({
      where: { organizationId, hrNotes: { contains: `[rehire:${exitId}]` }, status: { notIn: ["REJECTED", "OFFER_REJECTED", "NO_SHOW"] } },
      select: { id: true },
    });
    if (alreadyRejoined) throw Object.assign(new Error("A rehire invitation for this exit is already in the onboarding pipeline."), { statusCode: 409 });

    // The former login still holds the email. It is already deactivated, so it is moved aside
    // (kept for audit) and the person gets a new account when they join. Restored on failure.
    const tombstone = oldUser && oldUser.email.toLowerCase() === email ? `rehired+${oldUser.id}@deleted.workpulse.local` : null;
    if (tombstone) await prisma.user.update({ where: { id: oldUser.id }, data: { email: tombstone, isActive: false } });

    let result;
    try {
      result = await require("./onboarding.service").createJoiner(organizationId, actor.id, {
        firstName: employee.firstName,
        lastName: employee.lastName,
        phone: payload.phone || employee.phone,
        email,
        designation: payload.designation || employee.designation || "Employee",
        departmentId: payload.departmentId || employee.departmentId,
        branchId: payload.branchId || employee.branchId,
        shiftId: payload.shiftId || employee.shiftId,
        expectedJoinDate: payload.expectedJoinDate,
        proposedGrossMonthly: payload.proposedGrossMonthly,
      });
    } catch (error) {
      if (tombstone) await prisma.user.update({ where: { id: oldUser.id }, data: { email: oldUser.email } }).catch(() => {});
      throw error;
    }

    await prisma.onboardingCandidate.update({
      where: { id: result.candidate.id },
      data: { hrNotes: `Rehire of ${employee.employeeCode} (left ${new Date(exit.approvedLastWorkingDate || exit.preferredLastWorkingDate || exit.updatedAt).toISOString().slice(0, 10)}). [rehire:${exitId}]` },
    });
    return result;
  }

  /** Former employees who were invited back, with where each one is in joining again. */
  async listRehires(organizationId) {
    const candidates = await prisma.onboardingCandidate.findMany({
      where: { organizationId, hrNotes: { contains: "[rehire:" } },
      select: { id: true, firstName: true, lastName: true, email: true, designation: true, status: true, expectedJoinDate: true, actualJoiningDate: true, employeeId: true, hrNotes: true, createdAt: true },
      orderBy: { createdAt: "desc" },
    });
    const exitIdOf = (candidate) => /\[rehire:([0-9a-f-]+)\]/i.exec(candidate.hrNotes || "")?.[1];
    const [exits, joined] = await Promise.all([
      prisma.employeeExit.findMany({
        where: { organizationId, id: { in: candidates.map(exitIdOf).filter(Boolean) } },
        select: { id: true, approvedLastWorkingDate: true, preferredLastWorkingDate: true, employee: { select: { employeeCode: true } } },
      }),
      prisma.employee.findMany({
        where: { organizationId, id: { in: candidates.map((c) => c.employeeId).filter(Boolean) } },
        select: { id: true, employeeCode: true },
      }),
    ]);
    const exitById = new Map(exits.map((e) => [e.id, e]));
    const codeById = new Map(joined.map((e) => [e.id, e.employeeCode]));

    return candidates.map((c) => {
      const exit = exitById.get(exitIdOf(c));
      return {
        candidateId: c.id,
        exitId: exit?.id || null,
        name: `${c.firstName} ${c.lastName || ""}`.trim(),
        email: c.email,
        designation: c.designation,
        status: c.status,
        previousEmployeeCode: exit?.employee?.employeeCode || null,
        lastWorkingDate: exit?.approvedLastWorkingDate || exit?.preferredLastWorkingDate || null,
        newEmployeeCode: codeById.get(c.employeeId) || null,
        joiningDate: c.actualJoiningDate || c.expectedJoinDate,
      };
    });
  }

  /**
   * 9. Generate Exit Documentation Data (Full & Final, Relieving Letter, Experience Letter, Clearance Certificate)
   */
  async getExitDocumentData(organizationId, exitId, docType) {
    const allowedDocumentTypes = new Set([
      "FF_STATEMENT",
      "CLEARANCE_CERTIFICATE",
      "RELIEVING_LETTER",
      "EXPERIENCE_LETTER",
    ]);
    if (!allowedDocumentTypes.has(docType) && !/^CUSTOM_[A-Z0-9_-]{1,60}$/.test(String(docType || ""))) {
      const error = new Error("Unsupported exit document type");
      error.statusCode = 400;
      throw error;
    }

    const exit = await prisma.employeeExit.findFirst({
      where: { id: exitId, organizationId },
      include: {
        organization: true,
        employee: {
          include: {
            department: true,
            branch: true,
            salaryStructure: true,
            user: true,
          },
        },
        clearances: true,
        finalSettlement: true,
      },
    });

    if (!exit) {
      const error = new Error("Exit record not found");
      error.statusCode = 404;
      throw error;
    }

    if (!allowedDocumentTypes.has(docType)) {
      const customTemplate = presentExitDocumentTemplates(exit.organization.hrAccess?.EXIT_DOCUMENT_TEMPLATES)
        .customTemplates.find((item) => item.id === docType && item.enabled);
      if (!customTemplate) {
        const error = new Error("This custom exit document is unavailable or disabled.");
        error.statusCode = 404;
        throw error;
      }
    }

    const { employee, organization, clearances, finalSettlement } = exit;
    // The employment start date belongs to the employee profile. `createdAt`
    // can be the date an HR user imported or recreated the record.
    const joiningDate = employee.dateOfJoining || employee.createdAt || new Date();
    const exitDate = exit.approvedLastWorkingDate || exit.preferredLastWorkingDate || new Date();

    const formatDateStr = (d) =>
      new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "long", year: "numeric" });

    // Length of service in whole years and months, for the {{tenure}} placeholder.
    const start = new Date(joiningDate);
    const end = new Date(exitDate);
    let months = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
    if (end.getDate() < start.getDate()) months -= 1;
    months = Math.max(0, months);
    const years = Math.floor(months / 12);
    const remainder = months % 12;
    const tenure = [
      years ? `${years} year${years === 1 ? "" : "s"}` : "",
      remainder ? `${remainder} month${remainder === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(" ") || "less than a month";
    const exitTypeLabels = {
      RESIGNATION: "Resignation",
      TERMINATION: "Termination",
      RETIREMENT: "Retirement",
      MUTUAL_SEPARATION: "Mutual separation",
    };

    // Base document envelope
    const baseData = {
      docType,
      generatedDate: formatDateStr(new Date()),
      organization: {
        name: organization.name,
        // Left blank when not set, so a letter never carries an invented contact.
        email: organization.email || "",
        phone: organization.phone || "",
        address: organization.address || "",
        // A logo uploaded to S3 has no logoUrl, only a storage key; this maps it to the authenticated logo route.
        logoUrl: organizationLogoUrl(organization),
      },
      template: presentExitDocumentTemplates(organization.hrAccess?.EXIT_DOCUMENT_TEMPLATES),
      employee: {
        id: employee.id,
        code: employee.employeeCode,
        name: `${employee.firstName} ${employee.lastName || ""}`.trim(),
        avatarUrl: employeeAvatarUrl(employee),
        email: employee.user?.email || null,
        phone: employee.phone || null,
        designation: employee.designation || "Employee",
        department: employee.department?.name || "Operations",
        branch: employee.branch?.name || "Main HQ",
        joiningDate: formatDateStr(joiningDate),
        lastWorkingDay: formatDateStr(exitDate),
        tenure,
        status: employee.status,
      },
      exit: {
        id: exit.id,
        exitType: exit.exitType,
        exitTypeLabel: exitTypeLabels[exit.exitType] || exit.exitType,
        referenceNo: `EXIT-${String(employee.employeeCode || "").replace(/[^A-Za-z0-9-]/g, "").toUpperCase() || "EMP"}-${exit.id.slice(0, 6).toUpperCase()}`,
        status: exit.status,
        resignationDate: formatDateStr(exit.resignationDate),
        reason: exit.reason,
      },
    };

    if (docType === "FF_STATEMENT") {
      baseData.settlement = finalSettlement
        ? {
            ...finalSettlement,
            workedDaysInFinalMonth: Number(finalSettlement.workedDaysInFinalMonth),
            finalSalaryPayable: Number(finalSettlement.finalSalaryPayable),
            overtimePay: Number(finalSettlement.overtimePay),
            leaveEncashmentDays: Number(finalSettlement.leaveEncashmentDays),
            leaveEncashmentAmount: Number(finalSettlement.leaveEncashmentAmount),
            pendingReimbursements: Number(finalSettlement.pendingReimbursements),
            gratuityOrBonus: Number(finalSettlement.gratuityOrBonus),
            otherEarnings: Number(finalSettlement.otherEarnings),
            grossEarnings: Number(finalSettlement.grossEarnings),
            lopDays: Number(finalSettlement.lopDays),
            lopDeduction: Number(finalSettlement.lopDeduction),
            noticeShortfallDays: Number(finalSettlement.noticeShortfallDays),
            noticeShortfallDeduction: Number(finalSettlement.noticeShortfallDeduction),
            assetRecoveryAmount: Number(finalSettlement.assetRecoveryAmount),
            loanOrAdvanceRecovery: Number(finalSettlement.loanOrAdvanceRecovery),
            statutoryDeductions: Number(finalSettlement.statutoryDeductions),
            otherDeductions: Number(finalSettlement.otherDeductions),
            totalDeductions: Number(finalSettlement.totalDeductions),
            netPayable: Number(finalSettlement.netPayable),
          }
        : null;
    }

    if (docType === "CLEARANCE_CERTIFICATE") {
      baseData.clearances = clearances.map((c) => ({
        department: c.department,
        itemName: c.itemName,
        status: c.status,
        clearedBy: c.clearedBy || "Department Lead",
        clearedAt: c.clearedAt ? formatDateStr(c.clearedAt) : "Pending",
        recoveryAmount: Number(c.recoveryAmount),
        remarks: c.remarks || "No dues pending",
      }));
    }

    return baseData;
  }
}

module.exports = new OffboardingService();

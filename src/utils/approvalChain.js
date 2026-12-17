const ADMIN_ROLES = ["SUPER_ADMIN", "COMPANY_ADMIN"];

/**
 * Default approval chain for non-leave requests:
 *  - requests from EMPLOYEE accounts are reviewed by HR/manager or an admin
 *  - requests from privileged accounts are reviewed by an admin only
 * Leave requests have a separate HR-peer review exception below.
 */
const requiresAdminReview = (requesterRole) => requesterRole !== undefined && requesterRole !== null && requesterRole !== "EMPLOYEE";

const assertCanReview = (requesterRole, reviewerRole) => {
  if (requiresAdminReview(requesterRole) && !ADMIN_ROLES.includes(reviewerRole)) {
    const error = new Error("Requests raised by HR or admin accounts must be approved by an admin.");
    error.statusCode = 403;
    throw error;
  }
};

/** HR and Finance / Payroll Admin leave requests may be reviewed by HR or an admin. */
const assertCanReviewLeave = (requesterRole, reviewerRole) => {
  if (["HR", "FINANCE_PAYROLL_ADMIN"].includes(requesterRole) && (reviewerRole === "HR" || ADMIN_ROLES.includes(reviewerRole))) return;
  assertCanReview(requesterRole, reviewerRole);
};

/** Prisma filter hiding admin-only requests from reviewers who may not action them. */
const visibleToReviewer = (reviewerRole) =>
  ADMIN_ROLES.includes(reviewerRole) ? {} : { employee: { user: { is: { role: "EMPLOYEE" } } } };

/** HR can see employee, HR and Finance / Payroll Admin leave requests. */
const visibleToLeaveReviewer = (reviewerRole) =>
  ADMIN_ROLES.includes(reviewerRole)
    ? {}
    : reviewerRole === "HR"
      ? { employee: { user: { is: { role: { in: ["EMPLOYEE", "HR", "FINANCE_PAYROLL_ADMIN"] } } } } }
      : { employee: { user: { is: { role: "EMPLOYEE" } } } };

module.exports = { ADMIN_ROLES, requiresAdminReview, assertCanReview, assertCanReviewLeave, visibleToReviewer, visibleToLeaveReviewer };
